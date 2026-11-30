/**
 * turnlog.js — 回合日志：记下"这一轮开始了"，结束时划掉
 *
 * 为什么要有：桥接重启/断电时，一轮对话可能卡在中间——她回了半句，或者
 * 根本没来得及回。原来这种情况没有任何痕迹，重启后 catchup 只补消息，
 * 不知道上一轮是"说完了"还是"说到一半断了"。
 *
 * 判据来自 ops-handoff-design 第 10 篇：**从日志尾部往回折叠，而不是看最后一条事件**。
 * 这里用最朴素的形式：有 begin 没 end 的，就是未闭合。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIR = path.join(ROOT, 'data');
const FILE = path.join(DIR, 'turns.jsonl');

function append(rec) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(FILE, JSON.stringify(rec) + '\n', 'utf8');
  } catch {}
}

/** 记一轮开始，返回 id */
export function begin(key, meta = {}) {
  const id = crypto.randomUUID();
  append({ t: 'begin', id, key, at: Date.now(), chars: meta.chars || 0 });
  return id;
}

/** 划掉 */
export function end(id, outcome = 'ok') {
  if (!id) return;
  append({ t: 'end', id, at: Date.now(), outcome });
  trim();
}

/** 有 begin 没 end 的回合（重启后调用） */
export function open() {
  let lines = [];
  try {
    lines = fs.readFileSync(FILE, 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
  const begins = new Map();
  const ended = new Set();
  for (const line of lines) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r.t === 'begin') begins.set(r.id, r);
    else if (r.t === 'end') ended.add(r.id);
  }
  return [...begins.values()].filter((b) => !ended.has(b.id));
}

/** 只留最近 500 行，避免无限长 */
function trim() {
  try {
    const lines = fs.readFileSync(FILE, 'utf8').trim().split('\n');
    if (lines.length <= 500) return;
    fs.writeFileSync(FILE, lines.slice(-500).join('\n') + '\n', 'utf8');
  } catch {}
}

export const turnlog = { begin, end, open, FILE };
export default turnlog;
