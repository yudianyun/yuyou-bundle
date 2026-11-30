'use strict';
/**
 * status.js — 三态状态记录
 *
 * 为什么要有：二值判定（成功/失败）会把"降级运行"混进"正常"里。
 * 向量检索挂了静默退回字面检索，看起来一切正常，实际上只是不报错。
 *
 * 约定：
 *   ok       正常运行
 *   degraded 能用，但退了一档（必须能被看见）
 *   failed   不能用
 *
 * 写进 <data>/status.jsonl，一行一条。degraded / failed 同时打到 stderr。
 */

const fs = require('fs');
const path = require('path');

let DATA = null;
try {
  ({ DATA } = require('./paths'));
} catch {
  DATA = null;
}

function file() {
  // 优先用 paths.js 算出的数据目录；没有 paths.js 时（运行目录那种情况）落在 ../data
  return path.join(DATA || path.join(path.dirname(__dirname), 'data'), 'status.jsonl');
}

function mark(level, component, detail) {
  const rec = {
    at: new Date().toISOString(),
    level: level === 'failed' ? 'failed' : (level === 'degraded' ? 'degraded' : 'ok'),
    component: String(component || 'unknown'),
    detail: String(detail || '').slice(0, 300),
  };
  try {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify(rec) + '\n', 'utf8');
  } catch {}
  if (rec.level !== 'ok') {
    try { process.stderr.write(`[${rec.level}] ${rec.component}: ${rec.detail}\n`); } catch {}
  }
  return rec;
}

/** 读最近 n 条（给预检脚本用） */
function recent(n = 50) {
  try {
    const lines = fs.readFileSync(file(), 'utf8').trim().split('\n');
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

module.exports = { mark, recent, file, LEVELS: ['ok', 'degraded', 'failed'] };
