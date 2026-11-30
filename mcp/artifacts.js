'use strict';
/**
 * artifacts.js — 产物账本
 *
 * 为什么要有：桥接只能看见"她说了什么"，看不见"她到底做没做"。
 * 她说"画好了"，图可能没存下来；她说"记下了"，文件可能没写。
 * 这就是假完成：**声明的动作**和**实际发生的副作用**是两件事。
 *
 * 做法：每个有副作用的工具在真正落盘/真正发出去之后记一笔；
 * 桥接在回合结束时，拿她的自述和这一轮时间窗内的产物对一遍。
 *
 * 注意：这里只记"发生了"，不记"她说了什么"——账本不能由被检查者填写。
 */

const fs = require('fs');
const path = require('path');

let DATA = null;
try {
  ({ DATA } = require('./paths'));
} catch {
  DATA = null;
}

// 与 status.js 同一落点：桥接和 MCP 共用一个目录，否则查的时候只看到一半
const FALLBACK = 'E:\\devtools\\yuyou\\data';

function file() {
  return path.join(DATA || FALLBACK, 'artifacts.jsonl');
}

/** 记一笔真实发生的副作用 */
function record(component, action, ref, detail, ok) {
  const rec = {
    at: Date.now(),
    ok: ok !== false,
    component: String(component || 'unknown'),
    action: String(action || ''),
    ref: String(ref || '').slice(0, 200),
    detail: String(detail || '').slice(0, 200),
  };
  try {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify(rec) + '\n', 'utf8');
  } catch {}
  return rec;
}

/** 取时间窗内的产物 */
function since(ts) {
  try {
    const lines = fs.readFileSync(file(), 'utf8').trim().split('\n');
    const out = [];
    for (const line of lines.slice(-400)) {
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (r && r.at >= ts) out.push(r);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 核对一条产物是否还在、还对不对得上。
 * 发出去的东西（图片/语音/说说）本地核不了，标 unverifiable，不算失败。
 */
function verify(rec) {
  try {
    const kind = rec.component + '/' + rec.action;
    if (kind === 'draw/saved') {
      if (!fs.existsSync(rec.ref)) return { ok: false, reason: '图片文件不在了' };
      const st = fs.statSync(rec.ref);
      if (st.size < 500) return { ok: false, reason: '图片只有 ' + st.size + ' 字节' };
      return { ok: true };
    }
    if (kind === 'diary/write' || kind === 'memory/append' || kind === 'self/write' || kind === 'self/drop') {
      if (!fs.existsSync(rec.ref)) return { ok: false, reason: '文件不在了：' + rec.ref };
      const txt = fs.readFileSync(rec.ref, 'utf8');
      const probe = String(rec.detail || '').slice(0, 12);
      if (probe && !txt.includes(probe)) return { ok: false, reason: '文件里找不到写下的内容' };
      return { ok: true };
    }
    return { ok: true, unverifiable: true };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

module.exports = { record, since, verify, file };
