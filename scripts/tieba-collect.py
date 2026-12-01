"""tieba-collect.py — 匿名读贴吧，把楼主正文和楼层回复写成语料

为什么单独写 Python：贴吧接口需要签名，aiotieba 已经把这个做好了。
匿名可用，但要注意 get_threads 的默认排序（REPLY）拿不到数据，
必须显式用 CREATE 或 HOT。

输出：library/raw/forum/tieba-<日期>-<吧名>.jsonl
每行 { at, source, forum, tid, title, floor, text, like }
"""

import asyncio
import json
import os
import sys
from datetime import datetime

import aiotieba as tb
from aiotieba.enums import ThreadSortType

ROOT = r'E:\devtools\yuyou'
OUT_DIR = os.path.join(ROOT, 'library', 'raw', 'forum')

# 优先大吧（关注数实测，2026-12）：
#   李毅 34.1M · 英雄联盟 17.0M · 魔兽世界 14.7M · 王者荣耀 14.6M
#   孙笑川 8.0M · 抗压背锅 6.2M · 恋爱 5.8M · 情感 4.3M · 婚姻 4.0M
#   相亲 3.9M · 高考 3.7M · 考研 1.7M · 家里蹲 986k · 失恋 616k · 抑郁症 500k
#   职场 440k · 程序员 284k · 北漂 222k
FORUMS = [
    '孙笑川', '抗压背锅', '李毅',
    '恋爱', '情感', '婚姻', '相亲',
    '失恋', '抑郁症', '考研', '高考',
    '家里蹲', '职场', '程序员', '北漂',
    '魔兽世界', '英雄联盟', '王者荣耀',
]

MAX_THREADS_PER_FORUM = 8   # 每个吧取这么多主题帖（两种排序合起来）
MAX_POSTS_PER_THREAD = 20  # 每个主题帖取这么多楼层


def clean(frag_list):
    parts = []
    for f in frag_list:
        t = getattr(f, 'text', None)
        if t:
            parts.append(str(t))
    return ' '.join(parts).strip()


async def collect_forum(client, fname, day):
    rows = []
    seen_tid = set()
    for sort in (ThreadSortType.HOT, ThreadSortType.CREATE):
        try:
            threads = await client.get_threads(fname, 1, sort=sort)
        except Exception as e:
            print(f'[tieba] {fname} 列表失败: {e}', file=sys.stderr)
            continue
        picked = 0
        for th in threads:
            if picked >= MAX_THREADS_PER_FORUM:
                break
            if th.tid in seen_tid:
                continue
            if int(getattr(th, 'reply_num', 0) or 0) < 3:
                continue
            seen_tid.add(th.tid)
            picked += 1
            try:
                posts = await client.get_posts(th.tid, 1)
            except Exception:
                continue
            for p in posts[:MAX_POSTS_PER_THREAD]:
                txt = clean(p.contents)
                if len(txt) < 8 or len(txt) > 300:
                    continue
                rows.append({
                    'at': datetime.now().isoformat(timespec='seconds'),
                    'source': 'tieba',
                    'forum': fname,
                    'tid': str(th.tid),
                    'title': str(th.title or '')[:60],
                    'floor': int(getattr(p, 'floor', 0) or 0),
                    'text': txt,
                    'like': int(getattr(p, 'agree', 0) or 0),
                })
            await asyncio.sleep(0.4)
    if rows:
        os.makedirs(OUT_DIR, exist_ok=True)
        path = os.path.join(OUT_DIR, f'tieba-{day}-{fname}.jsonl')
        with open(path, 'a', encoding='utf-8') as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + '\n')
    print(f'[tieba] {fname}: {len(rows)} 条', file=sys.stderr)
    return len(rows)


async def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else len(FORUMS)
    day = datetime.now().strftime('%Y-%m-%d')
    total = 0
    async with tb.Client() as client:
        for fname in FORUMS[:limit]:
            total += await collect_forum(client, fname, day)
            await asyncio.sleep(0.8)
    print(json.dumps({'ok': True, 'lines': total}, ensure_ascii=False))


asyncio.run(main())
