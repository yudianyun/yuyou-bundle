"""mem_engine.py — 本地向量记忆引擎（无 key、无网络）

模型：Xenova/bge-small-zh-v1.5 (ONNX int8, 约 23MB)
做法：ONNX 前向 + mean pooling + L2 归一化，句向量 512 维。

对外两个用法：
  build  —— 扫描所有记忆来源，重新算向量与热度，写索引
  search —— 查询：向量相似度 + 热度加权，返回前 N 条 JSON

热度（heat）= 重要度 × 新鲜度 × 重复度
  重要度：来源自带的权重（记忆卡带"重要 N"，日记次之，闲聊最低）
  新鲜度：按半衰期衰减，越久越淡
  重复度：同一件事被提到几次，log 增长
浅的（重要度低、老、只出现过一次）最容易沉底。
"""

import json
import math
import os
import re
import sys
import time
from datetime import datetime

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

LIVE_DIR = os.environ.get('YUYOU_DATA') or _DATA

# 落盘位置由环境变量决定，默认落在包目录下的 data/（与 mcp/paths.js 同一套规则）
_HERE = os.path.dirname(os.path.abspath(__file__))
_DATA = os.environ.get("YUYOU_DATA") or os.path.join(os.path.dirname(_HERE), "data")
MODEL_DIR = os.environ.get("YUYOU_MODEL_DIR") or os.path.join(_DATA, "models", "bge-small-zh")
INDEX_PATH = os.environ.get("YUYOU_MEMORY_INDEX") or os.path.join(_DATA, "memory-index.npz")
META_PATH = os.path.join(os.path.dirname(INDEX_PATH), "memory-index-meta.jsonl")

STATE = os.environ.get("YUYOU_STATE") or os.path.join(_DATA, "state")
CHAR = os.environ.get("YUYOU_CHAR_MEMORY") or os.path.join(_DATA, "memory")
DIARY = os.environ.get("YUYOU_DIARY") or os.path.join(_DATA, "diary")

HALF_LIFE_DAYS = 10.0     # 新鲜度半衰期
MIN_KEEP_HEAT = 0.05      # 低于这个热度的条目，建索引时丢掉


# ── 模型 ────────────────────────────────────────────────────────
class Embedder:
    def __init__(self):
        self.tok = Tokenizer.from_file(os.path.join(MODEL_DIR, "tokenizer.json"))
        self.tok.enable_truncation(max_length=128)  # 记忆条目都很短
        self.sess = ort.InferenceSession(
            os.path.join(MODEL_DIR, "model_quantized.onnx"),
            providers=["CPUExecutionProvider"],
        )
        self.inputs = {i.name for i in self.sess.get_inputs()}

    def encode(self, texts):
        if not texts:
            return np.zeros((0, 512), dtype=np.float32)
        out = []
        for t in texts:
            enc = self.tok.encode(str(t)[:400])
            feed = {
                "input_ids": np.array([enc.ids], dtype=np.int64),
                "attention_mask": np.array([enc.attention_mask], dtype=np.int64),
            }
            if "token_type_ids" in self.inputs:
                feed["token_type_ids"] = np.array([enc.type_ids], dtype=np.int64)
            hidden = self.sess.run(None, feed)[0]          # (1, L, 512)
            mask = feed["attention_mask"][..., None]        # (1, L, 1)
            summed = (hidden * mask).sum(axis=1)
            counts = np.clip(mask.sum(axis=1), 1e-9, None)
            vec = summed / counts
            norm = np.linalg.norm(vec, axis=1, keepdims=True)
            out.append(vec / np.clip(norm, 1e-9, None))
        return np.vstack(out).astype(np.float32)


# ── 数据来源 ────────────────────────────────────────────────────
def _rows_chat():
    p = os.path.join(STATE, "social-v2.json")
    try:
        d = json.load(open(p, encoding="utf-8"))
    except Exception:
        return []
    rows = []
    for key, st in (d.get("conversations") or {}).items():
        for m in (st.get("recentMessages") or []):
            text = (m or {}).get("text")
            if not text:
                continue
            rows.append({
                "space": "chat",
                "who": "我" if m.get("isSelf") else (m.get("sender") or "对方"),
                "text": str(text)[:300],
                "when": (m.get("time") or 0) / 1000.0,
                "importance": 0.45,
            })
    return rows


def _rows_live():
    """桥接自己的活状态：state.json（迁移后所有对话都写这里）"""
    rows = []
    p = os.path.join(LIVE_DIR, "state.json")
    try:
        d = json.load(open(p, encoding="utf-8"))
    except Exception:
        return rows
    for key, st in (d.get("conversations") or {}).items():
        for m in (st.get("messages") or []):
            t = (m or {}).get("text")
            if not t:
                continue
            at = (m.get("at") or 0) / 1000.0
            rows.append({
                "space": "chat",
                "who": "我" if m.get("isSelf") else (m.get("from") or "对方"),
                "text": str(t)[:300],
                "when": at or None,
                "importance": 0.45,
            })
    return rows


def _rows_diary():
    rows = []
    if not os.path.isdir(DIARY):
        return rows
    for f in os.listdir(DIARY):
        if not f.endswith(".md"):
            continue
        try:
            ts = datetime.strptime(f[:-3], "%Y-%m-%d").timestamp()
        except Exception:
            ts = None
        for line in open(os.path.join(DIARY, f), encoding="utf-8"):
            t = line.strip().lstrip("#->* ").strip()
            if len(t) < 4:
                continue
            rows.append({"space": "diary", "who": "日记", "text": t[:300], "when": ts, "importance": 0.75})
    return rows


def _rows_effect():
    rows = []
    p = os.path.join(STATE, "effect-log.jsonl")
    if not os.path.exists(p):
        return rows
    for line in open(p, encoding="utf-8"):
        try:
            d = json.loads(line)
        except Exception:
            continue
        ts = None
        try:
            ts = datetime.fromisoformat(str(d.get("at")).replace("Z", "+00:00")).timestamp()
        except Exception:
            pass
        rows.append({
            "space": "effect",
            "who": "效果",
            "text": f"她说「{d.get('said','')}」→ 对方{d.get('reaction','')}",
            "when": ts,
            "importance": 0.6,
        })
    return rows


def _rows_card():
    rows = []
    p = os.path.join(CHAR, "memory-card-prompt-qq-groups.json")
    try:
        d = json.load(open(p, encoding="utf-8"))
    except Exception:
        return rows
    for _key, block in (d.get("blocks") or {}).items():
        for line in str(block).split("\n"):
            t = line.strip().lstrip("#->* ").strip()
            if len(t) < 4:
                continue
            imp = 0.55
            if "重要" in t:
                try:
                    num = int("".join(ch for ch in t.split("重要")[-1] if ch.isdigit())[:3] or 0)
                    imp = min(0.95, 0.4 + num / 150.0)
                except Exception:
                    pass
            when = None
            for token in t.split():
                try:
                    when = datetime.strptime(token, "%Y-%m-%d").timestamp()
                    break
                except Exception:
                    continue
            rows.append({"space": "card", "who": "记忆", "text": t[:300], "when": when, "importance": imp})
    return rows


# 没信息的内容不该进记忆：纯占位、纯应答、太短
_PLACEHOLDER = re.compile(r"^[\[【(（]?\s*(图片|表情|语音|视频|文件|动画表情|图|图\d+)\s*[\]】)）]?$")
_ACK = re.compile(r"^(?:嗯+|哦+|噢+|哈哈+|哈+|好|好的|行|可以|收到|知道了|是|对|在|？|\?|。|…+)+$")
SOURCE_WEIGHT = {"card": 1.25, "diary": 1.15, "effect": 1.0, "chat": 0.85}


def _useful(text):
    t = str(text or "").strip()
    if len(t) < 5:
        return False
    if _PLACEHOLDER.match(t):
        return False
    if _ACK.match(t):
        return False
    # 去掉链接后几乎没字的也丢掉
    if len(re.sub(r"https?://\S+", "", t).strip()) < 4:
        return False
    return True


def all_rows():
    rows = _rows_live() + _rows_chat() + _rows_diary() + _rows_effect() + _rows_card()
    return [r for r in rows if _useful(r.get("text"))]


# ── 热度 ────────────────────────────────────────────────────────
def heat_of(row, now, dup_count):
    imp = float(row.get("importance") or 0.45)
    when = row.get("when")
    if when:
        age_days = max(0.0, (now - float(when)) / 86400.0)
        fresh = math.exp(-age_days / HALF_LIFE_DAYS)
    else:
        fresh = 0.35
    repeat = 1.0 + 0.35 * math.log(1 + max(0, dup_count - 1))
    src = SOURCE_WEIGHT.get(row.get("space"), 1.0)
    return imp * src * (0.25 + 0.75 * fresh) * repeat


# ── build ───────────────────────────────────────────────────────
def build():
    emb = Embedder()
    rows = all_rows()
    if not rows:
        print(json.dumps({"ok": False, "error": "没有素材"}))
        return
    now = time.time()

    # 去重：同一句话只留一条，但记下重复次数（重复也是热度来源）
    seen = {}
    uniq = []
    for r in rows:
        k = (r["space"], r["text"][:60])
        if k in seen:
            seen[k] += 1
            continue
        seen[k] = 1
        uniq.append(r)

    vecs = emb.encode([f"{r['who']}：{r['text']}" for r in uniq])
    meta = []
    keep_idx = []
    for i, r in enumerate(uniq):
        dup = seen[(r["space"], r["text"][:60])]
        h = heat_of(r, now, dup)
        if h < MIN_KEEP_HEAT:
            continue
        keep_idx.append(i)
        meta.append({
            "space": r["space"],
            "who": r["who"],
            "text": r["text"],
            "when": r.get("when"),
            "dup": dup,
            "heat": round(h, 4),
        })

    if not keep_idx:
        print(json.dumps({"ok": False, "error": "全部低于热度门槛"}))
        return

    vecs = vecs[keep_idx]
    np.savez_compressed(INDEX_PATH, vecs=vecs)
    with open(META_PATH, "w", encoding="utf-8") as f:
        for m in meta:
            f.write(json.dumps(m, ensure_ascii=False) + "\n")
    print(json.dumps({"ok": True, "kept": len(meta), "dropped": len(uniq) - len(meta), "total": len(rows)}))


# ── search ──────────────────────────────────────────────────────
def search(query, space="all", limit=5):
    if not os.path.exists(INDEX_PATH):
        print(json.dumps({"ok": False, "error": "还没有索引"}))
        return
    emb = Embedder()
    qv = emb.encode([query])[0]
    vecs = np.load(INDEX_PATH)["vecs"]
    meta = [json.loads(l) for l in open(META_PATH, encoding="utf-8")]
    sims = vecs @ qv
    heats = np.array([m["heat"] for m in meta], dtype=np.float32)
    max_heat = float(heats.max()) or 1.0
    score = 0.72 * sims + 0.28 * (heats / max_heat)
    order = np.argsort(-score)
    out = []
    for i in order:
        m = meta[int(i)]
        if space not in ("all", "") and m["space"] != space:
            continue
        out.append({
            "space": m["space"],
            "when": datetime.fromtimestamp(m["when"]).strftime("%Y-%m-%d %H:%M") if m.get("when") else "",
            "who": m["who"],
            "text": m["text"],
            "sim": round(float(sims[int(i)]), 3),
            "heat": round(float(heats[int(i)]), 3),
        })
        if len(out) >= limit:
            break
    print(json.dumps({"ok": True, "hits": out}, ensure_ascii=False))


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "search"
    if cmd == "build":
        build()
    elif cmd == "search":
        q = sys.argv[2] if len(sys.argv) > 2 else ""
        sp = sys.argv[3] if len(sys.argv) > 3 else "all"
        lim = int(sys.argv[4]) if len(sys.argv) > 4 else 5
        search(q, sp, lim)
    else:
        print(json.dumps({"ok": False, "error": f"未知命令 {cmd}"}))
