#!/usr/bin/env node
/**
 * mcp-memory.js — 她自己的记忆检索
 *
 * 借了 dsh-mnemon 的分词与命中规则（中文二字滑窗、要求命中数随词数增长），
 * 和数据源分开存（记忆空间）的做法，但只做我们需要的部分：
 *
 *   space: chat    最近的对话
 *          diary   她自己写的日记
 *          effect  她说出去的话有什么效果
 *          card    记忆卡（长期印象）
 *
 * 不做 embedding，不做向量库——我们这点数据量，字面检索够用，而且零依赖、可解释。
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFile } = require('child_process');
const PKG = path.dirname(__dirname);   // 包根目录

const { PYTHON: PY, MEM_ENGINE: ENGINE, INDEX, DATA, STATE, CHAR, DIARY } = require('./paths');

/** 调本地向量引擎；失败就返回 null，调用方退回字面检索 */
function vectorSearch(query, space, limit) {
  return new Promise((resolve) => {
    execFile(PY, [ENGINE, 'search', query, space || 'all', String(limit || 5)],
      { timeout: 60000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const d = JSON.parse(String(stdout).trim().split('\n').pop());
          resolve(d && d.ok ? d.hits : null);
        } catch { resolve(null); }
      });
  });
}

/** 索引太旧就在后台重建（热度随时间衰减，需要定期重算） */
let rebuilding = false;
function maybeRebuild() {
  if (rebuilding) return;
  try {
    const st = fs.statSync(INDEX);
    if (Date.now() - st.mtimeMs < 6 * 3600 * 1000) return;
  } catch {}
  rebuilding = true;
  execFile(PY, [ENGINE, 'build'], { timeout: 600000 }, () => { rebuilding = false; });
}

// 落盘位置统一由 ./paths 决定（STATE / CHAR / DIARY 已在上面的 require 里取到）

// ── 分词：抄 dsh-mnemon 的规则 ────────────────────────────────
function tokens(value, max = 64) {
  const n = String(value || '').normalize('NFKC').toLowerCase();
  const out = [];
  for (const seg of n.split(/(\p{Script=Han}+)/gu)) {
    if (/^\p{Script=Han}+$/u.test(seg)) {
      const chars = [...seg];
      if (chars.length <= 2) out.push(seg);
      else for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i] + chars[i + 1]);
      continue;
    }
    out.push(...(seg.match(/[\p{L}\p{N}_-]+/gu) || []).filter((t) => t.length >= 2));
  }
  return [...new Set(out)].slice(0, max);
}

function requiredMatchCount(ts) {
  if (!ts.length) return 0;
  if (ts.length < 4) return 1;
  return Math.max(2, Math.ceil(ts.length / 4));
}

// ── 数据源 ────────────────────────────────────────────────────
function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}
function readLines(p) {
  try { return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
}

function loadChat() {
  // 桥接自己的活状态：<data>/state.json（迁移后所有对话都写这里）
  const live = readJson(path.join(DATA, 'state.json'), {});
  const rows = [];
  let hasLive = false;
  for (const [key, st] of Object.entries(live.conversations || {})) {
    for (const m of (st.messages || [])) {
      if (!m || !m.text) continue;
      hasLive = true;
      const t = Number(m.at) || 0;
      rows.push({
        space: 'chat',
        when: t > 1e12 ? t / 1000 : (t || null),
        key,
        who: m.isSelf ? '我' : (m.from || '对方'),
        text: String(m.text).slice(0, 300),
      });
    }
  }
  if (hasLive) return rows;
  // 兜底：SurfCore 时代的旧快照（迁移后就不再更新了，只当历史用）
  const d = readJson(path.join(STATE, 'social-v2.json'), {});
  const convs = d.conversations || {};
  for (const [key, st] of Object.entries(convs)) {
    for (const m of (st.recentMessages || [])) {
      if (!m || !m.text) continue;
      rows.push({
        space: 'chat',
        when: Number(m.time) || null,
        key,
        who: m.isSelf ? '我' : (m.sender || '对方'),
        text: String(m.text).slice(0, 300),
      });
    }
  }
  return rows;
}

function loadDiary() {
  let files = [];
  try { files = fs.readdirSync(DIARY).filter((f) => f.endsWith('.md')); } catch {}
  const rows = [];
  for (const f of files) {
    let txt = '';
    try { txt = fs.readFileSync(path.join(DIARY, f), 'utf8'); } catch { continue; }
    for (const line of txt.split('\n')) {
      const t = line.replace(/^[\s#\-*>]+/, '').trim();
      if (t.length < 4) continue;
      rows.push({ space: 'diary', when: Date.parse(f.replace('.md', '')) || null, key: f, who: '日记', text: t.slice(0, 300) });
    }
  }
  return rows;
}

function loadEffect() {
  return readLines(path.join(STATE, 'effect-log.jsonl')).map((ln) => {
    try {
      const d = JSON.parse(ln);
      return { space: 'effect', when: Date.parse(d.at) || null, key: d.key, who: '效果', text: `她说「${d.said}」→ 对方${d.reaction}`, got: d.got };
    } catch { return null; }
  }).filter(Boolean);
}

function loadCard() {
  const groups = readJson(path.join(CHAR, 'memory-card-prompt-qq-groups.json'), { blocks: {} });
  const rows = [];
  for (const [key, text] of Object.entries(groups.blocks || {})) {
    for (const line of String(text).split('\n')) {
      const t = line.replace(/^[\s#\-*>]+/, '').trim();
      if (t.length < 4) continue;
      rows.push({ space: 'card', when: null, key, who: '记忆', text: t.slice(0, 300) });
    }
  }
  return rows;
}

function allRows() {
  return [...loadChat(), ...loadDiary(), ...loadEffect(), ...loadCard()];
}

// ── 检索 ──────────────────────────────────────────────────────
function search(query, space, limit) {
  const rows = allRows().filter((r) => !space || space === 'all' || r.space === space);
  const qt = tokens(query);
  const need = requiredMatchCount(qt);
  if (!qt.length) return [];
  const now = Date.now();
  const scored = [];
  for (const r of rows) {
    const hay = tokens(`${r.who} ${r.text}`);
    const set = new Set(hay);
    let hit = 0;
    for (const t of qt) if (set.has(t)) hit += 1;
    if (hit < need) continue;
    const coverage = hit / qt.length;
    const recency = r.when ? Math.max(0, 1 - (now - r.when) / (30 * 86400000)) : 0.35;
    scored.push({ ...r, score: coverage * 1 + recency * 0.5 + hit * 0.02 });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((r) => ({
    space: r.space,
    when: r.when ? new Date(r.when).toISOString().slice(0, 16).replace('T', ' ') : '',
    who: r.who,
    text: r.text,
    score: Number(r.score.toFixed(2)),
  }));
}

const TOOL = {
  name: 'memory_recall',
  description:
    '想起来以前的事。按关键词在她的对话、日记、印象、效果记录里找。\n' +
    'space 可选：chat（对话）/ diary（日记）/ effect（说过的话有什么反应）/ card（长期印象）/ all（默认）。\n' +
    '找不到就直说想不起来——别编。找到的每条都带时间和来源。',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '要找的词或事' },
      space: { type: 'string', description: 'chat / diary / effect / card / all' },
      limit: { type: 'number', description: '返回几条，默认 5' },
    },
    required: ['query'],
  },
};

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'memory', version: '1.0.0' } });
    return;
  }
  if (method === 'tools/list') { reply(id, { tools: [TOOL] }); return; }
  if (method === 'tools/call') {
    try {
      if (params?.name !== 'memory_recall') throw new Error(`unknown tool ${params?.name}`);
      const a = params.arguments || {};
      const q = String(a.query || '');
      const sp = a.space || 'all';
      const lim = Math.min(20, Math.max(1, Number(a.limit) || 5));
      maybeRebuild();
      vectorSearch(q, sp, lim).then((vecHits) => {
        let text;
        if (vecHits && vecHits.length) {
          text = vecHits.map((h) => `[${h.space}${h.when ? ' ' + h.when : ''}] ${h.who}：${h.text}`).join('\n');
        } else {
          const hits = search(q, sp, lim);
          text = hits.length
            ? hits.map((h) => `[${h.space}${h.when ? ' ' + h.when : ''}] ${h.who}：${h.text}`).join('\n')
            : '没找到。这些事你大概不记得了。';
        }
        reply(id, { content: [{ type: 'text', text }] });
      });
    } catch (e) {
      reply(id, { content: [{ type: 'text', text: `检索失败：${e.message}` }], isError: true });
    }
    return;
  }
  if (id !== undefined) reply(id, {});
});
