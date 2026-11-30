/**
 * topics.js — 话题的状态
 *
 * 为什么要有：原来话题是"从 25 条里随机挑一条"，挑完就忘了。
 * 结果是她可能今天讲算经、后天还讲算经，跟"心里搁着事"没关系。
 *
 * 这里给每条话题记三件事：
 *   surfaced  被摆到她跟前的次数
 *   lastSeen  上次什么时候摆出来（用来冷却，别连着好几轮同一条）
 *   spoken    她真的聊起来了几次（用回复的词面重合判断）
 *
 * 选的时候：先排除冷却中的；优先从来没聊过的；其次聊得少的；
 * 被摆出来多次却一直没聊的，往后排——那说明这条她并不想接。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIR = path.join(ROOT, 'data');
const FILE = path.join(DIR, 'topics-state.json');

const COOLDOWN_MS = 6 * 3600 * 1000;     // 同一条至少隔 6 小时
const STALE_SURFACES = 4;                 // 摆出来 4 次都没聊 → 降权

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
  } catch {
    cache = {};
  }
  if (!cache.topics || typeof cache.topics !== 'object') cache.topics = {};
  return cache;
}

function save() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(cache, null, 1), 'utf8');
  } catch {}
}

function keyOf(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12);
}

function entryOf(text) {
  const st = load();
  const k = keyOf(text);
  st.topics[k] ??= { text: String(text).slice(0, 120), surfaced: 0, lastSeen: 0, spoken: 0, lastSpoken: 0 };
  return st.topics[k];
}

/**
 * 从候选里挑一条，并记一次 surfaced。
 * @param {string[]} pool 候选话题原文
 * @param {number} now
 * @returns {string} 选中的原文；pool 为空返回 ''
 */
export function pick(pool, now = Date.now()) {
  const list = (Array.isArray(pool) ? pool : []).filter(Boolean);
  if (!list.length) return '';

  const scored = list.map((text) => {
    const e = entryOf(text);
    const cooling = now - (e.lastSeen || 0) < COOLDOWN_MS;
    let score = 0;
    if (!cooling) score += 100;                       // 冷却结束的先考虑
    score += Math.max(0, 30 - (e.spoken || 0) * 10);  // 聊过的往后
    score += Math.max(0, 20 - (e.surfaced || 0) * 6); // 摆过多次没接的往后
    if (!e.surfaced) score += 15;                     // 全新的优先
    return { text, e, score, cooling };
  });

  // 全在冷却里就退而求其次：取最久没出现的那条
  const usable = scored.filter((s) => !s.cooling);
  const top = usable.length
    ? usable
    : [...scored].sort((a, b) => (a.e.lastSeen || 0) - (b.e.lastSeen || 0));

  const best = top.slice().sort((a, b) => b.score - a.score).slice(0, 3);
  const chosen = best[Math.floor(Math.random() * best.length)] || top[0];

  chosen.e.surfaced = (chosen.e.surfaced || 0) + 1;
  chosen.e.lastSeen = now;
  save();
  return chosen.text;
}

/**
 * 她的回复跟哪些话题对上了 → 记 spoken。
 * 判据用二字重合：中文没有空格，二元组重合是目前最省事又不太离谱的。
 */
export function markReply(reply, surfaces, now = Date.now()) {
  const r = String(reply || '');
  if (!r || !surfaces) return [];
  const hits = [];
  for (const text of Object.values(surfaces)) {
    const t = String(text || '');
    if (!t) continue;
    const grams = new Set();
    for (let i = 0; i < t.length - 1; i += 1) grams.add(t.slice(i, i + 2));
    let overlap = 0;
    for (const g of grams) if (r.includes(g)) overlap += 1;
    if (overlap >= 2) {
      const e = entryOf(t);
      e.spoken = (e.spoken || 0) + 1;
      e.lastSpoken = now;
      hits.push(t.slice(0, 20));
    }
  }
  if (hits.length) save();
  return hits;
}

export const topicsState = { pick, markReply, FILE };
export default topicsState;
