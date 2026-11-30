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
function record(component, action, ref, detail) {
  const rec = {
    at: Date.now(),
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

module.exports = { record, since, file };
