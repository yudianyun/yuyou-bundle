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
    let cooling = now - (e.lastSeen || 0) < COOLDOWN_MS;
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
      hits.push(t);
    }
  }
  if (hits.length) save();
  return hits;
}


/**
 * 从话题原文里认出书名，再去语料库找那条原文。
 * 话题长这样：「卢济塔尼亚人之歌那儿看到的一段：他拿命赌…」
 * 之所以要这一步：话题只在那一轮的提示词里，说完就没了。
 * 她不记得出自哪本书，是因为出处从来没进过她能持久读到的地方。
 */
const EXTRACT_DIR = path.join(ROOT, 'library', 'extracts');
const READINGS = path.join(ROOT, 'library', 'notes', 'readings.jsonl');
let readingsCache = null;
let extractIndex = null;

function loadReadings() {
  if (readingsCache) return readingsCache;
  readingsCache = [];
  try {
    for (const line of fs.readFileSync(READINGS, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { readingsCache.push(JSON.parse(line)); } catch {}
    }
  } catch {}
  return readingsCache;
}

function loadExtracts() {
  if (extractIndex) return extractIndex;
  extractIndex = new Map();
  try {
    for (const f of fs.readdirSync(EXTRACT_DIR)) {
      if (!f.endsWith('.json')) continue;
      const arr = JSON.parse(fs.readFileSync(path.join(EXTRACT_DIR, f), 'utf8'));
      for (const e of Array.isArray(arr) ? arr : []) {
        if (!e || !e.source || !e.excerpt) continue;
        if (!extractIndex.has(e.source)) extractIndex.set(e.source, e.excerpt);
      }
    }
  } catch {}
  return extractIndex;
}

function grams(text, max = 60) {
  const t = String(text || '').replace(/\s+/g, '');
  const g = new Set();
  for (let i = 0; i < t.length - 1 && g.size < max; i += 1) g.add(t.slice(i, i + 2));
  return g;
}

/**
 * 话题原文 → 出处。
 * 话题长这样：「卢济塔尼亚人之歌那儿看到的一段：他拿命赌…」
 * 她读这些书时留下了笔记（library/notes/readings.jsonl），里面有原文摘录和当时的判断。
 * 出处从来没进过她能持久读到的地方，所以说完就"不记得是哪本书、为什么这么说"。
 */
export function sourceOf(topicText) {
  const t = String(topicText || '');
  const readings = loadReadings();
  const books = new Set(readings.map((r) => r.book).filter(Boolean));
  for (const b of loadExtracts().keys()) books.add(b);

  let book = '';
  for (const b of books) if (t.startsWith(b) || t.includes(b)) { book = b; break; }
  if (!book) return null;

  const paraphrase = t.includes('：') ? t.slice(t.indexOf('：') + 1) : t;
  const target = grams(paraphrase);

  let best = null;
  for (const r of readings) {
    if (r.book !== book || !r.note) continue;
    const g = grams(r.note);
    let score = 0;
    for (const x of target) if (g.has(x)) score += 1;
    if (!best || score > best.score) best = { score, r };
  }

  if (best && best.score >= 2) {
    return { book, excerpt: String(best.r.excerpt || '').slice(0, 220), note: String(best.r.note || '').slice(0, 220), at: best.r.at, matched: true };
  }
  // 匹配不上也至少把书名和她读这本书的笔记带回去——
  // "哪本书"能答，"为什么"有她自己当时的判断可引，比什么都没有强。
  const sameBook = readings.filter((r) => r.book === book && r.note);
  if (sameBook.length) {
    const r = sameBook[Math.floor(Math.random() * sameBook.length)];
    return { book, excerpt: String(r.excerpt || '').slice(0, 220), note: String(r.note || '').slice(0, 220), at: r.at, matched: false };
  }
  const idx = loadExtracts();
  if (idx.has(book)) return { book, excerpt: String(idx.get(book)).slice(0, 220), note: '', matched: false };
  return { book, excerpt: '', note: '', matched: false };
}


// ── 从整张记忆里挑，而不是只查"想聊"那两个桶 ────────────
// 训练成果是分层的（想过/读过/知道/学会/心情…），新东西不断进来。
// 只从固定池子里轮换，等于把记忆当成一份不更新的清单。
const LAYER_WEIGHT = {
  读过: 1.0, 想聊: 1.0, 想过: 0.85, 想问: 0.85,
  知道: 0.7, 学会: 0.65, 心情: 0.5, 说法: 0.5,
};
const LAYERS_CHAT = ['读过', '想聊', '想过', '知道', '学会', '说法'];
const LAYERS_ASK = ['想问'];   // 问句只在「想问」这层，别的层是陈述，硬当问题会怪

/**
 * 从记忆行里挑一条。传进来的必须已经过滤掉"她自己的话"。
 * @param {Array<{who,text,at,importance}>} rows
 * @param {{layers:string[], now?:number}} opts
 */
const recentSources = [];   // 最近挑过的"出处"，避免连着全是同一本书

function sourceKeyOf(text) {
  const book = (String(text).match(/《([^》]+)》/) || [])[1];
  if (book) return book;
  // 新闻整体算一个来源：不同门户的新闻连着发一样单调
  if (/新闻[】·]/.test(String(text))) return 'news';
}

export function pickFromMemory(rows, { layers = LAYERS_CHAT, now = Date.now() } = {}) {
  const cands = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const text = String(r.text || '').trim();
    if (text.length < 8) continue;
    const base = LAYER_WEIGHT[r.who];
    if (!base) continue;
    if (!layers.includes(r.who)) continue;

    const e = entryOf(text);
    let cooling = now - (e.lastSeen || 0) < COOLDOWN_MS;

    const at = Date.parse(r.at || '') || 0;
    const ageDays = at ? (now - at) / 86400000 : 30;
    const fresh = Math.exp(-ageDays / 14);          // 越新越优先，两周衰减到 1/e
    const imp = (Number(r.importance) || 50) / 100;
    const untouched = Math.max(0, 0.3 - (e.surfaced || 0) * 0.08);
    const talkedPenalty = Math.min(0.3, (e.spoken || 0) * 0.1);

    let score = base * (fresh * 0.5 + imp * 0.3 + untouched) - talkedPenalty;

    // 新闻有自己的生命周期：当天最该说，三天后基本没人聊了。
    // 不单独加权的话，70 条书的话题会把两条新闻永久埋掉。
    const isNews = /新闻[】·]/.test(text) || /^【\d{4}-\d{2}-\d{2}/.test(text);
    if (isNews) {
      // 当天的新闻不该按 6 小时冷却，但也不能独占：2 小时内提过就先让人。
      if (ageDays <= 1) cooling = now - (e.lastSeen || 0) < 2 * 3600 * 1000;
      if (ageDays <= 1) score += 0.22;
      else if (ageDays <= 3) score += 0.2;
      else if (ageDays <= 7) score -= 0.2;
      else score -= 0.6;
      // 科技类新闻比地方政务新闻更适合聊天
      if (/IT之家/.test(text)) score += 0.12;
    }

    // 风格笔记（"说话是……""句式……"）当背景知识可以，拿来聊天就成了讲写作手法，
    // 对方接不上。降权，但不排除——它仍然是她的记忆。
    // 直接排除：风格笔记当话题只会变成讲写作手法，对方接不上。
    // 它仍然是记忆，检索得到，只是不主动拿来开场。
    if (/：说话|说话是|说话像|句式|写法|用词|腔调|叙述是/.test(text) && !/场景：/.test(text)) continue;
    // "看到过《X》里的一段：……" 这类是写作观察，拿来开场就变成讲手法
    if (/^看到过/.test(text) && !/场景：/.test(text)) continue;

    // 连着几轮都是同一本书会很单调
    const src = sourceKeyOf(text);
    const srcPenalty = src && recentSources.slice(-3).includes(src) ? 0.35 : 0;

    cands.push({ text, score: score - srcPenalty, cooling, lastSeen: e.lastSeen || 0, src });
  }

  if (!cands.length) return '';
  // 全在冷却里也不能空着：退而取最久没摆出来的那条（否则冷却期她一句都聊不出来）
  let pool = cands.filter((c) => !c.cooling);
  if (!pool.length) pool = [...cands].sort((a, b) => a.lastSeen - b.lastSeen).slice(0, 3);

  // 按类别先分流，再在类别内按分数挑：
  // 否则新闻/某个大来源的高分会把 top4 占满，怎么抽都是它。
  const kindOf = (c) => (/新闻[】·]/.test(c.text) ? 'news' : /别人的事/.test(c.text) ? 'forum' : 'book');
  const groups = { news: [], forum: [], book: [] };
  for (const c of pool) groups[kindOf(c)].push(c);
  const avail = ['news', 'forum', 'book'].filter((k) => groups[k].length);
  let kind = 'book';
  if (avail.length) {
    // 用户要求：新闻占大头，名著收着来
    const weights = { news: 0.55, forum: 0.3, book: 0.15 };
    const total = avail.reduce((a, k) => a + weights[k], 0);
    let r = Math.random() * total;
    for (const k of avail) {
      r -= weights[k];
      if (r <= 0) { kind = k; break; }
    }
  }
  const chosenGroup = groups[kind].length ? groups[kind] : pool;
  chosenGroup.sort((a, b) => b.score - a.score);
  const top = chosenGroup.slice(0, 4);
  const chosen = top[Math.floor(Math.random() * top.length)];
  if (chosen.src) {
    recentSources.push(chosen.src);
    if (recentSources.length > 6) recentSources.shift();
  }
  const e = entryOf(chosen.text);
  e.surfaced = (e.surfaced || 0) + 1;
  e.lastSeen = now;
  save();
  return chosen.text;
}

export const LAYERS = { chat: LAYERS_CHAT, ask: LAYERS_ASK };

export const topicsState = { pick, pickFromMemory, markReply, sourceOf, LAYERS, FILE };
export default topicsState;
