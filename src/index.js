/**
 * index.js — 鱼油自己的桥接
 *
 * 链路：SnowLuma(OneBot) → 这里 → DSH → 这里 → SnowLuma → QQ
 * 不经过任何第三方桥接。
 *
 * 默认 dryRun：只打印"她本来会回什么"，不发到 QQ。
 * 确认没问题后把 config.json 里的 behavior.dryRun 改成 false。
 */

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { DshClient } from './dsh.js';
import { OneBot } from './onebot.js';
import { PromptBuilder } from './prompt.js';
import { guardOutgoing, humanize } from './guard.js';
import { Memory } from './memory.js';
import { Ledger } from './ledger.js';
import { Slang } from './slang.js';
import { judge } from './judge.js';
import { Reporter } from './reporter.js';
import { normalize } from './inbox.js';
import { Mood } from './mood.js';
import { judgeMoodEvent } from './mood-judge.js';
import { refreshIdentityFile } from './identity.js';
import statusMod from '../mcp/status.js';
import artifactsMod from '../mcp/artifacts.js';
import { claimsOf } from './claims.js';
import topicsMod from './topics.js';
import { turnlog } from './turnlog.js';
import { growQuestions } from './curiosity.js';
import { refreshNews } from './news.js';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
const IS_MAIN = /index\.js$/.test(process.argv[1] || '');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const STATE_DIR = path.join(ROOT, 'data');
const LOG_DIR = path.join(ROOT, 'logs');
for (const d of [STATE_DIR, LOG_DIR]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });

function log(...a) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${a.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(path.join(LOG_DIR, 'yuyou.log'), line + '\n', 'utf8'); } catch {}
}

// ── 状态：每个会话最近的消息、最后来信时间 ──────────────
const statePath = path.join(STATE_DIR, 'state.json');
let state = { conversations: {} };
try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {}
const sentLog = [];   // 她最近发出去的：{id, text, at, key}



let lastSaveErrorAt = 0;
const saveState = () => {
  try {
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    if (Date.now() - lastSaveErrorAt > 60000) {
      lastSaveErrorAt = Date.now();
      log('[state] 写盘失败（重启会丢消息）：', e?.message ?? e);
    }
  }
};
function convOf(key) {
  state.conversations[key] ??= {
    messages: [], lastIncomingAt: 0, lastSentAt: 0, turns: 0, sessionAt: 0,
    seq: 0, readThroughSeq: 0, unread: [],
  };
  return state.conversations[key];
}

/** 把收到的图存到磁盘：历史里只留引用，之后还能取回来 */
function saveIncomingMedia(key, messageId, media) {
  const dir = path.join(STATE_DIR, 'media');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const out = [];
  for (const [i, m] of (media || []).entries()) {
    if (!m?.buffer) continue;
    const mime = (() => {
      const b = m.buffer;
      if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
      if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
      if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
      if (b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
      return 'image/jpeg';
    })();
    const suffix = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' })[mime] || 'jpg';
    const name = `${String(messageId || Date.now()).replace(/[^\w]/g, '')}-${i}.${suffix}`;
    const file = path.join(dir, name);
    try {
      fs.writeFileSync(file, m.buffer);
      out.push({ file, mime, at: Date.now(), bytes: m.buffer.length });
    } catch {}
  }
  return out;
}

/** 按消息里的引用把图读回来（历史里翻图用） */
function loadStoredMedia(refs, ttlMs) {
  const now = Date.now();
  const out = [];
  for (const r of refs || []) {
    if (!r?.file) continue;
    if (ttlMs && now - (r.at || 0) > ttlMs) continue;
    try {
      const buffer = fs.readFileSync(r.file);
      if (buffer.length > 200) out.push({ buffer, mime: r.mime || 'image/jpeg', at: r.at });
    } catch {}
  }
  return out;
}

/** 记一条进来（带 seq），并进未读队列 */
/** 撤回的话在记忆里降权：它并没有真的说出口 */
function demoteRecalled(key, text) {
  const probe = String(text || '').slice(0, 20);
  if (!probe) return;
  try {
    const file = path.join(ROOT, 'data', 'memory.jsonl');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    let hit = false;
    const out = lines.map((line) => {
      try {
        const d = JSON.parse(line);
        if (d.who !== '我' || hit) return line;
        if (!String(d.text || '').includes(probe)) return line;
        hit = true;
        d.importance = 15;
        // 落盘时可能已经加过前缀，别叠两层
        if (!String(d.text || '').startsWith('【撤回过】')) d.text = '【撤回过】' + String(d.text || '');
        return JSON.stringify(d);
      } catch { return line; }
    });
    if (hit) fs.writeFileSync(file, out.join('\n') + '\n', 'utf8');
  } catch {}
}

function pushIncoming(conv, msg) {
  conv.unread ??= [];
  // 同一 messageId 只入一次（补历史重放会重复）
  if (msg.messageId) {
    conv.seenIds ??= [];
    if (conv.seenIds.includes(String(msg.messageId))) return null;
    conv.seenIds.push(String(msg.messageId));
    if (conv.seenIds.length > 200) conv.seenIds.splice(0, conv.seenIds.length - 200);
  }
  conv.seq = (conv.seq || 0) + 1;
  const item = { ...msg, seq: conv.seq, at: Date.now() };
  conv.messages.push(item);
  conv.unread.push({ seq: item.seq, from: item.from, text: String(item.text).slice(0, 200), at: item.at });
  if (conv.unread.length > 50) conv.unread.splice(0, conv.unread.length - 50);
  if (conv.messages.length > 200) conv.messages.splice(0, conv.messages.length - 200);
  return item;
}

/** 这一轮该看的未读（最多 30 条），并返回折叠信息 */
function takeSnapshot(conv) {
  conv.unread ??= [];
  const unread = conv.unread.slice(-30);
  const folded = Math.max(0, (conv.unread.length) - unread.length);
  return { unread: unread.map((u) => ({ ...u })), folded, readThroughSeq: conv.readThroughSeq || 0 };
}

// 会话轮换：一段会话聊够轮数就换，换的时候留两句交接
const ROLL_TURNS = cfg.behavior.rolloverTurns || 20;
function needRoll(conv) {
  return (conv.turns || 0) >= ROLL_TURNS;
}
function handoffOf(conv) {
  const recent = conv.messages.slice(-8).filter((m) => m && m.text);
  const lines = recent.map((m) => `${m.isSelf ? '我' : '对方'}：${String(m.text).slice(0, 40)}`);
  const open = (() => {
    for (let i = conv.messages.length - 1; i >= 0; i -= 1) {
      const m = conv.messages[i];
      if (m.isSelf && /[？?]/.test(String(m.text))) {
        const answered = conv.messages.slice(i + 1).some((x) => !x.isSelf);
        if (!answered) return `我上次问过「${String(m.text).slice(0, 24)}」，还没人答`;
      }
    }
    return '';
  })();
  return ['【接着上面聊】', open, '最近几句：', ...lines].filter(Boolean).join('\n');
}

// ── 组件 ────────────────────────────────────────────────
// DSH 的网页端口每次启动都变。插件会把当前地址放进 DSH_WEB_URL，
// 有这个就用它，没有才退回 config.json 里的地址。
const dshBaseUrl = String(process.env.DSH_WEB_URL || '').trim() || cfg.dsh.baseUrl;
if (process.env.DSH_WEB_URL) log(`[dsh] 用插件给的地址 ${dshBaseUrl}（config 里是 ${cfg.dsh.baseUrl}）`);

const dsh = new DshClient({
  baseUrl: dshBaseUrl,
  preset: cfg.dsh.preset,
  workspacePath: cfg.dsh.workspacePath,
  log,
});
const prompt = new PromptBuilder({ root: ROOT, config: cfg, log });
const memory = new Memory({ root: ROOT, config: { ...cfg, log } });
prompt.memory = memory;
const ledger = new Ledger({ root: ROOT, model: 'deepseek-flash', log });
const slang = new Slang({ root: ROOT, log });
const mood = new Mood({ root: ROOT, config: cfg, log });
prompt.slang = slang;

// ── 批量收消息：静默窗口内合并，最长不超过 maxBatchMs ────
const pending = new Map(); // key -> {timer, firstAt, newCount}
function schedule(key, { direct = false } = {}) {
  const p = pending.get(key) ?? { timer: null, firstAt: Date.now(), direct: false };
  if (direct) p.direct = true;
  p.newCount = (p.newCount || 0) + 1;
  if (p.timer) clearTimeout(p.timer);
  const elapsed = Date.now() - p.firstAt;
  const key_isPrivate = String(key).startsWith('private:');
  const win = key_isPrivate
    ? (cfg.behavior.batchWindowPrivateMs ?? 4000)
    : (p.direct ? (cfg.behavior.batchWindowDirectMs ?? 3000) : (cfg.behavior.batchWindowGroupMs ?? 6000));
  const wait = Math.min(win, Math.max(800, cfg.behavior.maxBatchMs - elapsed));
  p.timer = setTimeout(() => {
    pending.delete(key);
    void react(key).catch((e) => {
      log('[error]', key, e?.message ?? e);
      void reporter?.report('E003', `${key} ${Reporter.describe(e)}`);
    });
  }, wait);
  pending.set(key, p);
}

function inQuietHours() {
  const qs = cfg.behavior.quietStart || '01:30';
  const qe = cfg.behavior.quietEnd || '08:30';
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
  const a = toMin(qs), b = toMin(qe);
  return a <= b ? (mins >= a && mins < b) : (mins >= a || mins < b);
}

// 唤醒节流：间隔太短、或当天超限，就不醒
const wakeStats = { day: '', count: 0, lastAt: 0 };
function wakeAllowed() {
  const today = new Date().toISOString().slice(0, 10);
  if (wakeStats.day !== today) { wakeStats.day = today; wakeStats.count = 0; }
  if (wakeStats.count >= (cfg.behavior.maxWakesPerDay || 400)) return 'daily-cap';
  if (Date.now() - wakeStats.lastAt < (cfg.behavior.minWakeGapMs || 20000)) return 'too-soon';
  return '';
}

const busy = new Set();
const busySince = new Map();   // key -> 开始时间，用来抓"卡死但不报错"的回合
const queued = new Map();

// 事后复盘：让她自己回看"这次错在哪"，把结论写成能照做的经验
const reflectAt = new Map();
async function reflect(key, { why = '', herText = '', context = '' } = {}) {
  const last = reflectAt.get(key) || 0;
  if (Date.now() - last < 30 * 60 * 1000) {
    log(`[reflect] ${key} 半小时内刚复盘过，跳过`);
    return null;
  }
  reflectAt.set(key, Date.now());
  try {
    const r = await dsh.turn(`reflect:${Date.now()}`, [
      '回看一下你刚才说的话。',
      herText ? `你说的：「${String(herText).slice(0, 300)}」` : '',
      context ? `当时的情况：${String(context).slice(0, 200)}` : '',
      why ? `哪里不对：${why}` : '',
      '',
      '只回答一个问题：这次错在哪，下次怎么做才对。',
      '写成一条能照做的经验，20 字以内，用第一人称。不要安慰自己，也不要写空话。',
      '只给这一条，不要解释。',
    ].filter(Boolean).join('\n'), { media: [] });
    const text = (typeof r === 'string' ? r : r.text || '').trim().split('\n')[0].slice(0, 80);
    if (!text) return null;
    memory.append({ key, who: '学会', text: `【复盘】${text}`, isSelf: false, importance: 70 });
    try {
      fs.appendFileSync(path.join(ROOT, 'data', 'reflections.jsonl'), JSON.stringify({ at: new Date().toISOString(), key, why, herText: String(herText).slice(0, 200), lesson: text }) + '\n', 'utf8');
    } catch {}
    log(`[reflect] ${key} 自己总结：${text}`);
    return text;
  } catch (e) {
    log('[reflect] 失败：', e?.message ?? e);
    return null;
  }
}

async function react(key, opts = {}) {
  if (busy.has(key)) {
    queued.set(key, opts);
    log(`[busy] ${key} 正在回话，这一条排队`);
    return;
  }
  busy.add(key);
  busySince.set(key, Date.now());
  try {
    await reactInner(key, opts);
  } finally {
    busy.delete(key);
    busySince.delete(key);
    if (queued.has(key)) {
      const next = queued.get(key);
      queued.delete(key);
      setTimeout(() => { void react(key, next).catch((e) => log('[error]', key, e?.message ?? e)); }, 300);
    }
  }
}

async function reactInner(key, opts = {}) {
  const blocked = wakeAllowed();
  if (blocked && !opts.force) {
    log(`[throttle] ${key} 跳过（${blocked}）`);
    // 不要清 pendingMedia：图常常是和"这是什么意思"一起到的，
    // 清掉之后下一次唤醒就只剩文字，她只能回"看不见"。留图、靠时效过期。
    return;
  }
  if (opts.proactive && inQuietHours() && !opts.force) {
    log(`[quiet] 深夜静默，不主动`);
    return;
  }
  wakeStats.lastAt = Date.now();
  wakeStats.count += 1;
  const conv = convOf(key);
  const last = conv.messages.filter((m) => !m.isSelf).slice(-6);
  if (!last.length) { conv.pendingMedia = []; return; }
  // 主动开口：只在提示词里加一句提示，不能往对话里塞假消息
  // （之前塞了「（这会儿没人说话）」，被她当成"你"说的话，严重污染上下文）


  const snap = takeSnapshot(conv);
  const promptText = prompt.build({
    key,
    messages: conv.messages.slice(-12),
    lastIncomingAt: conv.lastIncomingAt,
    snapshot: snap,
    recentSelfTexts: conv.messages.filter((m) => m.isSelf).map((m) => m.text).slice(-8),
    sessionSeed: conv.sessionAt || 1,
    proactive: Boolean(opts.proactive),
  });

  let finalPrompt = promptText;
  if (needRoll(conv)) {
    const block = handoffOf(conv);
    log(`[rollover] ${key} 聊了 ${conv.turns} 轮，换新会话`);
    dsh.resetSession(key);
    conv.turns = 0;
    conv.sessionAt = Date.now();
    finalPrompt = `${block}\n\n${promptText}`;
  }

  // 上一轮被打断的话，告诉她一声（这是背景事实，不是伪造的对话）
  if (conv.interrupted) {
    const mins = Math.max(1, Math.round((Date.now() - (conv.interrupted.at || Date.now())) / 60000));
    finalPrompt = `${finalPrompt}\n\n（上一轮你回到一半被打断了，${mins} 分钟前的事。还有没说完的就接着说完，不用重来。）`;
    delete conv.interrupted;
  }
  log(`[wake] ${key}，带 ${conv.messages.slice(-12).length} 条上下文，提示词 ${finalPrompt.length} 字`);
  const t0 = Date.now();
  let reply;
  let turnId = null;
  try {
    const mediaTtl = cfg.behavior.mediaTtlMs ?? 10 * 60 * 1000;
    const histTtl = cfg.behavior.mediaHistoryTtlMs ?? 24 * 3600 * 1000;
    // 历史里翻图：对方说"那张图/看看/什么意思"时，把最近消息里的图取回来
    const talkAboutImage = /那张图|这张图|看图|看看图|图上|图里|图片|发的那/.test(String(conv.messages.filter((x) => !x.isSelf).slice(-2).map((x) => x.text).join(' ')));
    if (!(conv.pendingMedia || []).length && talkAboutImage) {
      const recentRefs = conv.messages.slice(-6).flatMap((x) => x.media || []).slice(-2);
      const stored = loadStoredMedia(recentRefs, histTtl);
      if (stored.length) {
        conv.pendingMedia = stored;
        log(`[media] 从历史取回 ${stored.length} 张图（对方在问图）`);
      }
    }
    const rawMedia = (conv.pendingMedia || []).filter((m) => !m.at || Date.now() - m.at < mediaTtl);
    conv.pendingMedia = [];
    // 同一张图只传一次
    const seenHash = new Set();
    const media = [];
    for (const m of rawMedia) {
      if (!m?.buffer) continue;
      const h = `${m.buffer.length}:${m.buffer.slice(0, 32).toString('hex')}`;
      if (seenHash.has(h)) continue;
      seenHash.add(h);
      media.push(m);
    }
    turnId = turnlog.begin(key, { chars: finalPrompt.length });
    const turnResult = await dsh.turn(key, finalPrompt, { media });
    reply = typeof turnResult === 'string' ? turnResult : turnResult.text;
    const usage = typeof turnResult === 'string' ? null : turnResult.usage;
    if (usage) {
      const row = ledger.record({ key, turn: Date.now(), usage });
      if (row) log(`[ledger] 这一轮 ${row.b.cacheHit + row.b.cacheMiss + row.b.output} token，¥${row.cny}`);
    }

    // 发之前自查一次：她最容易犯的毛病是把别人的话当自己的判断。
    // 这一步只在她用的是"别人的事/新闻"话题时做，省 token。
    const topicNow = String((prompt._lastTopics && prompt._lastTopics.chat) || '');
    if (cfg.behavior.selfReview !== false && /别人的事|新闻/.test(topicNow) && reply) {
      try {
        const rv = await dsh.turn(key, [
          '你刚要发出去的是这几段：',
          String(reply).slice(0, 600),
          '',
          '发之前自己看一遍，只查两件事：',
          '1. 有没有哪句只是把评论区/帖子里的话复述了一遍，却当成我自己的看法？',
          '2. 有没有没交代背景就冒出来的片段（对方不知道前面发生了什么）？',
          '有问题就改好，直接给改完的整段；没问题就原样给我。不要解释。',
        ].join('\n'), { media: [] });
        const rvText = (typeof rv === 'string' ? rv : rv.text || '').trim();
        if (rvText.length > 5 && rvText.length < 1200) {
          if (rvText !== String(reply).trim()) {
            log(`[self-review] 她自己改了：${rvText.slice(0, 40)}`);
            reply = rvText;
          } else {
            log('[self-review] 她看过了，没问题');
          }
        }
      } catch (e) {
        log('[self-review] 跳过：', e?.message ?? e);
      }
    }
  } catch (e) {
    log('[dsh 失败]', e?.message ?? e);
    conv.pendingMedia = [];          // 失败就丢掉，别留到下一轮重复传
    turnlog.end(turnId, 'failed');
    void reporter?.report('E001', Reporter.describe(e));
    return;
  }
  const seconds = Math.round((Date.now() - t0) / 1000);
  log(`[dsh] 用时 ${seconds}s，回 ${reply.length} 字`);
  trackCost({ key, promptChars: finalPrompt.length, replyChars: reply.length, seconds });

  // 出口闸：按句子过滤，只丢越界的那一句，别因为半句坏话整条不发
  const selfTexts = conv.messages.filter((m) => m.isSelf).map((m) => m.text).slice(-8);
  const personaText = prompt.personaText();
  const sentences = String(reply).split(/(?<=[。！？!?…])/).map((x) => x.trim()).filter(Boolean);
  const kept = [];
  for (const sent of (sentences.length ? sentences : [reply])) {
    const v = guardOutgoing(sent, { recentSelfTexts: selfTexts, personaText });
    if (v.ok) { kept.push(sent); continue; }
    log(`[guard:${v.code}] 丢一句：${sent.slice(0, 30)}（${v.hint.slice(0, 20)}）`);
  }
  const cleaned = kept.join('');
  if (!cleaned.trim()) {
    // 全被拦了：让她改一版重说，而不是一直沉默
    log('[guard] 整条都越界，让她重说');
    try {
      const retry = await dsh.turn(key, `你刚才那句越界了（${sentences.length} 句都被拦）。换一句说，别解释。`, { media: [] });
      const t2 = typeof retry === 'string' ? retry : retry.text;
      if (t2 && t2.trim()) {
        const v2 = guardOutgoing(t2, { recentSelfTexts: selfTexts, personaText });
        if (v2.ok) {
          reply = t2;
          log(`[guard] 改好了：${t2.slice(0, 30)}`);
        } else {
          log('[guard] 改完还是不行，这条不发');
          return;
        }
      } else return;
    } catch (e) {
      log('[guard] 重说失败：', e?.message ?? e);
      return;
    }
  } else if (sentences.length > kept.length) {
    // 有句子被拦：先让她自己整段重说（而不是我们替她剪掉）
    const dropped = (sentences.length ? sentences : [reply]).filter((x) => !kept.includes(x));
    log(`[guard] ${dropped.length} 句越界，让她自己重说：${dropped.join('／').slice(0, 50)}`);
    try {
      const fixPrompt = [
        '你刚要说的整段是：',
        String(reply).slice(0, 300),
        '',
        `其中这几句不能发：${dropped.map((x) => `「${x.slice(0, 40)}」`).join('、')}`,
        '原因是它们越界（替他编现场/认低/答应做不到的事之类）。',
        '把整段重新说一遍——该说的照说，只是别越界。不要解释你在改什么。',
      ].join('\n');
      const retry = await dsh.turn(key, fixPrompt, { media: [] });
      const t2 = (typeof retry === 'string' ? retry : retry.text || '').trim();
      if (t2) {
        const okText = t2
          .split(/(?<=[。！？!?…])/)
          .map((x) => x.trim())
          .filter(Boolean)
          .filter((x) => guardOutgoing(x, { recentSelfTexts: selfTexts, personaText }).ok)
          .join('');
        if (okText.trim()) {
          reply = okText;
          log(`[guard] 她重说了一版：${okText.slice(0, 40)}`);
        } else {
          reply = cleaned;
          log(`[guard] 重说还是越界，只发干净部分：${cleaned.slice(0, 40)}`);
        }
      } else {
        reply = cleaned;
      }
    } catch (e) {
      log('[guard] 重说失败，只发干净部分：', e?.message ?? e);
      reply = cleaned;
    }
  }

  const noisy = cfg.guard.humanNoise ? humanize(reply, { typoRate: cfg.guard.typoRate, cutRate: cfg.guard.cutRate }) : reply;
  const finalText = noisy.trim();
  if (!finalText) { turnlog.end(turnId, 'empty'); return; }

  // 分条：她自己用换行分段，就按段发（跟真人连发几条一样）
  const segments = finalText
    .split(/\n+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 6);

  let sentCount = 0;
  const recalledTexts = [];   // 本轮被撤回了哪些句
  let resaid = false;         // 撤回过一次就补说一次，不无限补
  const DRY = cfg.behavior.dryRun !== false && process.env.YUYOU_SEND !== '1';
  if (DRY) {
    log(`[dry-run] 本想发 ${segments.length} 条：${segments.join(' / ').slice(0, 120)}`);
  } else {
    for (const [i, seg] of segments.entries()) {
      try {
        if (/^\[语音\]/.test(seg)) {
          const said = seg.replace(/^\[语音\]\s*/, '');
          const wav = await speak(said);
          if (wav) { await onebot.sendVoice(key, wav); artifactsMod.record('voice', 'sent', key, said.slice(0, 40)); }
          else await onebot.send(key, said);
          sentCount += 1;
          log(`[send:voice] ${key}: ${said.slice(0, 30)}`);
        } else if (/^\[图\].*http/i.test(seg)) {
          const url = seg.replace(/^\[图\]\s*/, '');
          await onebot.sendImage(key, url);
          artifactsMod.record('media', 'image', key, String(url).slice(0, 60));
          sentCount += 1;
          log(`[send:image] ${key}: ${url.slice(0, 50)}`);
        } else {
          // 偶尔引用一下她说的是哪句（真人也会这么做）
          // 旧消息也能引：先问 SnowLuma 在不在（get_msg），能查到就带上
          let quote = i === 0 && conv.lastMessageId && Math.random() < (cfg.behavior.quoteRate ?? 0.15)
            ? conv.lastMessageId : null;
          if (quote) {
            // 引用前先确认这条在 SnowLuma 里查得到。
            // 刚到的消息偶尔还没索引完（会报 quote target unresolved），
            // 所以失败再等 1.2 秒重试一次，仍不到就不带引用发。
            let ok = await onebot.canQuote(quote);
            if (!ok) {
              await new Promise((r) => setTimeout(r, 1200));
              ok = await onebot.canQuote(quote);
            }
            if (!ok) {
              log(`[quote] ${key} 引用目标 ${quote} 查不到，这条不引用`);
              quote = null;
            }
          }
          const sentRes = await onebot.send(key, seg, quote);
          const mid = sentRes?.data?.message_id;
          if (mid) {
            sentLog.push({ id: String(mid), text: seg, at: Date.now(), key });
            if (sentLog.length > 30) sentLog.shift();
            // 自己说的也留 id：之后要引用"她刚说过的哪句"才找得到
            conv.messages.push({ isSelf: true, text: seg, at: Date.now(), messageId: mid });
            if (conv.messages.length > 200) conv.messages.splice(0, conv.messages.length - 200);
          }
          log(`[send] ${key} (${i + 1}/${segments.length})${quote ? '（引用）' : ''}: ${seg.slice(0, 40)}`);
          sentCount += 1;
          // 先发后判：0.5~3 秒内越界就撤回（比"判完再发"快 1~3 秒）
          // 出口闸是 fail-open 的：判定超时/报错一律放行，只记日志。
          // 这是有意的取舍——错了的代价是"她多说一句"，反方向的代价是"她哑掉"。
          // 想改成 fail-closed 之前先读 docs/规避的做法.md 第一条。
          if (cfg.guard.semantic !== false && mid) {
            void judge(seg).then(async (j) => {
              if (!j.ok) {
                const ok = await onebot.recall(mid);
                log(`[judge:${j.code}] ${j.reason}｜${ok ? '已撤回' : '撤回失败'}：${seg.slice(0, 30)}`);
                if (ok) {
                  // 撤回成功 = 这句没留在对话里，历史里也标掉
                  const c2 = convOf(key);
                  const hit = [...c2.messages].reverse().find((x) => x.isSelf && String(x.text).includes(seg.slice(0, 20)));
                  if (hit) hit.recalled = true;
                  recalledTexts.push(seg);
                  c2.recalled = Array.isArray(c2.recalled) ? c2.recalled : [];
                  c2.recalled.push({ text: seg, at: Date.now() });
                  if (c2.recalled.length > 20) c2.recalled.shift();
                  // 撤回了不能就这么没了：让她换个说法补一句
                  if (!resaid) {
                    resaid = true;
                    try {
                      const why = j.reason ? `撤回原因：${j.reason}。` : '';
                      const r2 = await dsh.turn(key, [
                        `你刚才那句话被撤回了。${why}`,
                        '如果是因为你说了需要身体才能做的事（做饭、洗碗、出门、吃过了、剪头发…），',
                        '别硬改口，顺势找补一句——承认自己没有身体、做不了这些，但心意是真的。',
                        '如果是别的越界（替对方编现场、答应做不到的事），就换个说法把意思说清楚。',
                        '只说一句，别重复原来的字，别解释你在改。',
                      ].join('\n'), { media: [] });
                      const t2 = (typeof r2 === 'string' ? r2 : r2.text || '').trim();
                      if (t2) {
                        const clean2 = cfg.guard.humanNoise ? humanize(t2, { typoRate: cfg.guard.typoRate, cutRate: cfg.guard.cutRate }) : t2;
                        if (clean2.trim()) {
                          await onebot.send(key, clean2.trim().slice(0, 300));
                          log(`[resay] 撤回后补说了一句：${clean2.slice(0, 30)}`);
                        }
                      }
                    } catch (e) {
                      log('[resay] 补说失败：', e?.message ?? e);
                    }
                  }
                  // 撤回过的话在记忆里降权：它没真的说出口
                  try {
                    demoteRecalled(key, seg);
                  } catch {}
                  void reflect(key, { why: `被撤回，原因：${j.reason || j.code || '越界'}`, herText: seg });
                  saveState();
                }
              }
            }).catch((e) => { statusMod.mark('degraded', 'guard', '判定失败，已放行：' + (e && e.message ? e.message : e)); });
          }
        }
      } catch (e) {
        log('[send 失败]', e?.message ?? e);
        void reporter?.report('E002', Reporter.describe(e));
      }
      if (i < segments.length - 1) await new Promise((r) => setTimeout(r, 700 + Math.random() * 900));
    }
  }

  // 假完成核查：她声称做了的，和实际发出去的，对一下
  if (!DRY) {
    if (sentCount === 0 && segments.length) {
      log('[send] 一条都没发出去，不记为说过');
      statusMod.mark('failed', 'send', `${segments.length} 段全部没发出去`);
      turnlog.end(turnId, 'unsent');
      return;
    }
    if (/\[文件\]/.test(finalText)) {
      log('[verify] 她提到发文件，但桥接没有发文件的能力');
      statusMod.mark('degraded', 'send', '声称发了文件，实际没有实现');
    }
  }
  conv.messages.push({ isSelf: true, text: finalText, at: Date.now() });
  conv.turns = (conv.turns || 0) + 1;
  // 已读水位：这一轮看到的未读都算读过了
  if (snap.unread.length) {
    conv.readThroughSeq = snap.unread[snap.unread.length - 1].seq;
    conv.unread = conv.unread.filter((u) => u.seq > conv.readThroughSeq);
  }
  // 记忆落盘（SurfCore 由它的记忆模块做，我们自己做）
  if (cfg.behavior.memoryWrite !== false) {
    try {
      const peerMsg = conv.messages.filter((m) => !m.isSelf).slice(-1)[0];
      if (peerMsg?.text) memory.append({ key, who: peerMsg.from || '对方', text: peerMsg.text, isSelf: false });
      const recents = (conv.recalled || []).filter((r) => Date.now() - r.at < 120000).map((r) => r.text.slice(0, 20));
      const wasRecalled = recents.some((r) => finalText.includes(r));
      const memText = wasRecalled && !String(finalText).startsWith('【撤回过】') ? '【撤回过】' + finalText : finalText;
      const memEntry = memory.append({ key, who: '我', text: memText, isSelf: true, importance: wasRecalled ? 15 : undefined });
      if (memEntry) artifactsMod.record('memory', 'append', memory.file || '', finalText.slice(0, 60));
    } catch (e) {
      log('[memory] 写入失败：', e?.message ?? e);
    }
  }
  // 产物核对：她声称做了的事，和这一轮真实发生的副作用对一遍。
  // 账本由工具自己写，不由她填写——被检查者不能同时是记录者。
  if (!DRY) {
    const artifacts = artifactsMod.since(t0);

    // ① 工具自己报的失败：她不说也要被看见
    const failedArts = artifacts.filter((a) => a.ok === false);
    if (failedArts.length) {
      const detail = failedArts.map((a) => a.component + '：' + a.detail).join(' | ');
      statusMod.mark('failed', 'artifact', detail);
      log(`[verify] 这一轮有 ${failedArts.length} 个动作失败：${detail}`);
    }

    // ② 她的自述 vs 产物
    const claims = claimsOf(finalText);
    if (claims.length) {
      const good = artifacts.filter((a) => a.ok !== false);
      if (!good.length) {
        statusMod.mark('degraded', 'claim', `她自称「${claims.join('、')}」，但这一轮没有任何成功产物`);
        log(`[verify] 声称「${claims.join('、')}」但产物账本为空`);
      } else {
        const bad = good.map((a) => ({ a, v: artifactsMod.verify(a) })).filter((x) => !x.v.ok);
        if (bad.length) {
          statusMod.mark('failed', 'claim', '产物对不上：' + bad.map((b) => b.a.component + '/' + b.a.action + '：' + b.v.reason).join(' | '));
          log(`[verify] 产物核对失败：` + bad.map((b) => b.v.reason).join(' | '));
        } else {
          statusMod.mark('ok', 'claim', `「${claims.join('、')}」对应 ${good.length} 条产物，且都在`);
        }
      }
    }
  }

  // 记下她刚说的一段：对方敷衍时用来复盘
  if (!DRY && sentCount > 0) {
    conv.lastSentText = finalText;
    conv.lastSentAt = Date.now();
  }

  // 主动开口过就记一笔：否则 lastIncomingAt 不变，下次检查她仍然'闲了几个钟头'
  if (opts.proactive && !DRY && sentCount > 0) conv.lastProactiveAt = Date.now();

  // 提了那个话题就必须把出处贴上：她可以决定说不说，但不能说了又不给出处
  if (!DRY && prompt._lastTopicSource && !finalText.includes(prompt._lastTopicSource)) {
    try {
      const usedTopic = prompt._lastTopics && topicsMod.markReply(finalText, prompt._lastTopics).length > 0;
      if (usedTopic) {
        await onebot.send(key, `出处：${prompt._lastTopicSource}`);
        log(`[link] 补上出处：${prompt._lastTopicSource}`);
      }
    } catch (e) {
      log('[link] 贴出处失败：', e?.message ?? e);
    }
  }
  prompt._lastTopicSource = '';

  // 她这一轮如果聊到了话题池里的东西，给那条话题记一功
  if (prompt._lastTopics) {
    const hits = topicsMod.markReply(finalText, prompt._lastTopics);
    if (hits.length) {
      log(`[topics] 聊到了：${hits.map((h) => h.slice(0, 12)).join('、')}`);
      // 话题只活在那一轮的提示词里，说完出处就丢了——
      // 她后面被问"哪本书、为什么这么说"就答不上来。落成记忆才留得住。
      for (const h of hits) {
        const src = topicsMod.sourceOf(h);
        if (!src) continue;
        const ext = src.excerpt ? `原文「${String(src.excerpt).slice(0, 70)}」` : '';
        const note = src.note ? `我记着：${String(src.note).slice(0, 90)}` : '';
        const line = `《${src.book}》里那段${ext ? '，' + ext : ''}${note ? '；' + note : ''}。我跟人聊起过：${h.slice(0, 50)}`;
        try {
          memory.append({ key, who: '读过', text: line.slice(0, 240), isSelf: false });
          log(`[topics] 出处已记下：${src.book}`);
        } catch {}
      }
    }
  }

  turnlog.end(turnId, 'ok');
  conv.lastSentAt = Date.now();
  if (conv.messages.length > 200) conv.messages.splice(0, conv.messages.length - 200);
  saveState();
}


/**
 * 她自己发了句没头没尾的话 → 让她补一句上下文
 *
 * 判断"没头没尾"：
 *   - 太短（<= 10 字），且
 *   - 最近十分钟没有对话（没有可承接的上文）
 * 补的时候给她看自己刚发的那句，让她自己接。
 */
async function selfSupplement(key, text) {
  const conv = convOf(key);
  const t = String(text || '').trim();
  if (t.length > 12) return;
  // 只看"对方多久没说话"——她自己刚发过不算有上文
  const lastIn = conv.lastIncomingAt || 0;
  const gapMin = (Date.now() - lastIn) / 60000;
  if (gapMin < 20) {
    log(`[self-send] "${t}" 有上文（${Math.round(gapMin)} 分钟前聊过），不用补`);
    return;
  }
  if (conv.supplementedAt && Date.now() - conv.supplementedAt < 30 * 60 * 1000) return;

  conv.supplementedAt = Date.now();
  log(`[self-send] "${t}" 有点悬空，让她补一句`);

  const hint = [
    `你刚自己发了一句：「${t}」`,
    '对方看到这句可能不知道你在说什么。',
    '接着补一句，把话接上。一句，短，别解释你在补充。',
  ].join('\n');

  try {
    const promptText = prompt.build({
      key,
      messages: [...(conv.messages || []).slice(-6), { isSelf: false, text: hint, at: Date.now() }],
      lastIncomingAt: Date.now(),
      sessionSeed: conv.sessionAt || 1,
    });
    const r = await dsh.turn(key, promptText);
    const extra = String(typeof r === 'string' ? r : r.text).trim();
    if (!extra) return;
    const segs = String(extra).split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 1);
    for (const seg of segs) {
      await onebot.send(key, seg);
      sentLog.push({ text: seg, at: Date.now(), key });
      log(`[self-supplement] ${key}: ${seg.slice(0, 40)}`);
    }
  } catch (e) {
    log('[self-supplement 失败]', e?.message ?? e);
  }
}

/** 语音：调本地 TTS（海星），返回 wav 路径 */
async function speak(text) {
  try {
    const res = await fetch('http://127.0.0.1:8765/v1/speak/file', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: String(text).slice(0, 120) }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    const dir = path.join(ROOT, 'data', 'voice');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `v-${Date.now()}.wav`);
    fs.writeFileSync(f, buf);
    return f;
  } catch (e) {
    log('[tts 失败]', e?.message ?? e);
    return '';
  }
}

// ── 她自己的 QQ 通道 API（本地 3919，只给本机的她调）──────
import http from 'node:http';

function startSelfApi() {
  let isDuplicate = false;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const json = (o, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(o));
    };
    const readBody = () => new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
    });

    (async () => {
      // 看自己刚说了什么
      if (u.pathname === '/sent') {
        return json({ ok: true, sent: sentLog.slice(-10).map((x) => ({ id: x.id, text: x.text.slice(0, 80), at: new Date(x.at).toISOString().slice(11, 19) })) });
      }
      // 撤回
      if (u.pathname === '/recall' && req.method === 'POST') {
        const { id } = await readBody();
        const hit = sentLog.find((x) => String(x.id) === String(id));
        if (!hit) return json({ ok: false, error: '没有这句（只能撤最近发过的）' }, 404);
        const ok = await onebot.recall(hit.id);
        log(`[self-recall] 她撤回了：${hit.text.slice(0, 30)} ${ok ? '成功' : '失败'}`);
        if (ok) {
          // 自己撤回的话也算没说过：记忆里降权
          const c = convOf(key);
          c.recalled = Array.isArray(c.recalled) ? c.recalled : [];
          c.recalled.push({ text: hit.text, at: Date.now() });
          if (c.recalled.length > 20) c.recalled.shift();
          demoteRecalled(key, hit.text);
          saveState();
        }
        return json({ ok, recalled: hit.text.slice(0, 60), hint: ok ? '撤回了；想接着说就说，不想说也行' : '撤回失败' });
      }
      // 发消息（她自己想发的时候，随时都行）
      if (u.pathname === '/send' && req.method === 'POST') {
        const { key, text, quote } = await readBody();
        if (!key || !text) return json({ ok: false, error: 'key 和 text 都要' }, 400);
        let q = quote || null;
        if (q) {
          const live = Array.isArray(convOf(key).liveIds) ? convOf(key).liveIds : [];
          if (!live.includes(String(q)) && !(await onebot.canQuote(q))) {
            log(`[quote] ${key} 引用目标 ${q} 在 SnowLuma 里查不到，这条不带引用发`);
            q = null;
          }
        }
        const r = await onebot.send(key, String(text), q);
        const mid = r?.data?.message_id;
        if (mid) {
          sentLog.push({ id: String(mid), text: String(text), at: Date.now(), key });
          artifactsMod.record('qq', 'send', key, String(text).slice(0, 40));
        } else {
          artifactsMod.record('qq', 'failed', key, '发送没有返回 messageId', false);
          log(`[tool-send] ${key} 没拿到 messageId，可能没发出去`);
        }
        log(`[tool-send] ${key}: ${String(text).slice(0, 40)}`);
        // 发出去的话要能听懂：太短或者没有来由，让她自己补一句上下文
        void selfSupplement(key, String(text)).catch(() => {});
        return json({ ok: true, messageId: mid });
      }
      // 看历史
      if (u.pathname === '/history') {
        const key = u.searchParams.get('key') || '';
        const count = Math.min(50, Number(u.searchParams.get('count')) || 15);
        const rows = await onebot.fetchHistory(key, count);
        return json({ ok: true, messages: rows.map((r) => ({ from: r.isSelf ? '我' : r.from, text: r.text.slice(0, 120), time: r.time })) });
      }
      // 会话状态
      if (u.pathname === '/state') {
        const key = u.searchParams.get('key') || '';
        const c = convOf(key);
        return json({ ok: true, messageCount: c.messages.length, unread: (c.unread || []).length, lastIncomingAt: c.lastIncomingAt, turns: c.turns || 0 });
      }
      // 发图
      if (u.pathname === '/image' && req.method === 'POST') {
        const { key, url } = await readBody();
        if (!key || !url) return json({ ok: false, error: 'key 和 url 都要' }, 400);
        await onebot.sendImage(key, String(url));
        artifactsMod.record('media', 'image', key, String(url).slice(0, 60));
        return json({ ok: true });
      }
      // 发表情
      if (u.pathname === '/sticker' && req.method === 'POST') {
        const { key, emojiId } = await readBody();
        if (!key) return json({ ok: false, error: 'key 要' }, 400);
        if (!emojiId) {
          const list = await fetch('http://127.0.0.1:3000/fetch_custom_face', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.snowluma.accessToken}` },
            body: JSON.stringify({ count: 100 }),
            signal: AbortSignal.timeout(15000),
          }).then((r) => r.json()).catch(() => ({}));
          const faces = (list?.data || []).map((f) => ({ id: f.emoji_id, desc: f.desc || f.emoji_name || '' }));
          return json({ ok: true, stickers: faces });
        }
        const seg = [{ type: 'mface', data: { emoji_id: String(emojiId), key: String(emojiId), summary: '[表情]' } }];
        await onebot.sendSegments(key, seg);
        artifactsMod.record('sticker', 'sent', key, String(emojiId));
        return json({ ok: true });
      }
      // 发语音
      if (u.pathname === '/voice' && req.method === 'POST') {
        const { key, text } = await readBody();
        if (!key || !text) return json({ ok: false, error: 'key 和 text 都要' }, 400);
        const wav = await speak(String(text).slice(0, 120));
        if (!wav) return json({ ok: false, error: '合成失败' }, 500);
        await onebot.sendVoice(key, wav);
        artifactsMod.record('voice', 'sent', key, String(text).slice(0, 40));
        return json({ ok: true });
      }
      // 优雅停机：重启时用这个，别用 kill
      if (u.pathname === '/shutdown' && req.method === 'POST') {
        json({ ok: true, message: '正在退出' });
        log('[shutdown] 收到退出请求，先断开 QQ 再退');
        setTimeout(() => {
          try { onebot.close('restart'); } catch {}
          setTimeout(() => process.exit(0), 400);
        }, 100);
        return;
      }
      // 手动让她复盘一次（主人指出问题后可以直接喂进来）
      if (u.pathname === '/reflect' && req.method === 'POST') {
        const body = await readBody();
        const k = body.key || `private:${cfg.ownerQQ}`;
        const lesson = await reflect(k, { why: body.why || '主人指出有问题', herText: body.text || '', context: body.context || '' });
        return json({ ok: Boolean(lesson), lesson });
      }
      // 手动催一次（调试/兜底用）
      // 让她自己补新闻（也给我们手动用）
      if (u.pathname === '/news/refresh' && req.method === 'POST') {
        const r = await refreshNews({ dsh, memory, root: ROOT, key: `private:${cfg.ownerQQ}`, log, limit: 6 });
        return json({ ok: true, ...r });
      }
      // 手动触发一次唤醒（测试主动开口用；proactive=true 走真正的主动路径）
      if (u.pathname === '/wake' && req.method === 'POST') {
        const { key, proactive } = await readBody();
        if (!key) return json({ ok: false, error: 'key 要' }, 400);
        log(`[wake:manual] ${key} proactive=${Boolean(proactive)}`);
        setTimeout(() => {
          void react(key, { proactive: Boolean(proactive) }).catch((e) => log('[wake:manual 失败]', e?.message ?? e));
        }, 50);
        return json({ ok: true, key, proactive: Boolean(proactive) });
      }
      if (u.pathname === '/nudge' && req.method === 'POST') {
        const { key } = await readBody();
        if (!key) return json({ ok: false, error: 'key 要' }, 400);
        schedule(key, { direct: true });
        return json({ ok: true, queued: key });
      }
      return json({ ok: false, error: 'not found' }, 404);
    })().catch((e) => json({ ok: false, error: e?.message ?? String(e) }, 500));
  });
  srv.listen(3919, '127.0.0.1', () => log('[self-api] 已开：http://127.0.0.1:3919（她自己的 QQ 通道）'));
}
startSelfApi();

let reporter = null;

// ── OneBot ──────────────────────────────────────────────
const onebot = new OneBot({
  wsUrl: cfg.snowluma.wsUrl,
  httpUrl: cfg.snowluma.httpUrl,
  accessToken: cfg.snowluma.accessToken,
  log,
  onMessage: (m) => {
    // 白名单
    const allowed = (cfg.allow.private || []).map(String);
    if (m.isPrivate && !allowed.includes(m.userId)) {
      log(`[skip] 陌生人 ${m.userId}`);
      return;
    }
    if (!m.isPrivate && !(cfg.allow.groups || []).map(String).includes(m.groupId)) {
      log(`[skip] 未放行的群 ${m.groupId}`);
      return;
    }
    const myNames = cfg.behavior.callNames || ['鱼油', '鲸鱼娘', '小鲸鱼'];
    const calledByName = myNames.some((n) => (m.text || '').includes(n));
    const direct = m.atMe || calledByName;
    if (!m.isPrivate && !direct && !cfg.behavior.groupAlwaysReply) {
      log(`[skip] 群里没 @ 我（${m.groupId}）`);
      return;
    }

    // 统一处理：取图、转写、展开、识别文件 —— 都在这里做完，再交给她
    void (async () => {
      const conv = convOf(m.key);
      conv.lastMessageId = m.messageId || conv.lastMessageId;
      conv.lastMessageAt = Date.now();
      if (m.messageId) {
        conv.liveIds = Array.isArray(conv.liveIds) ? conv.liveIds : [];
        conv.liveIds.push(String(m.messageId));
        if (conv.liveIds.length > 50) conv.liveIds.shift();
      }
      const norm = await normalize({ message: m.segments || [], sender: { nickname: m.sender } }, { onebot, log });
      if (norm.empty) {
        log(`[inbox] ${m.key} 这条没有任何内容，跳过`);
        return;
      }
      // 对方只回了一个字/一句话没接住 → 让她回看一次（每半小时最多一次）
      {
        const t0 = String(norm.text || '').trim();
        if (conv.lastSentText && Date.now() - (conv.lastSentAt || 0) < 10 * 60 * 1000) {
          const perfunctory = t0.length <= 2 || /^(哦|嗯|哦哦|嗯嗯|好|行|好吧|行吧|随便|……|\.{2,}|\?|？|啊|哈)$/.test(t0);
          if (perfunctory) void reflect(m.key, { why: '对方只回了一个字，没接住', herText: conv.lastSentText, context: t0 });
        }
      }
      const savedMedia = norm.media.length ? saveIncomingMedia(m.key, m.messageId, norm.media) : [];
      if (norm.media.length) {
        conv.pendingMedia = norm.media.map((mm) => ({ ...mm, at: Date.now() }));
        log(`[inbox] ${m.key} 带 ${norm.media.length} 张图（已存盘 ${savedMedia.length} 张）`);
      }
      if (norm.notes.length) log(`[inbox] ${m.key} ${norm.notes.join(',')}`);
      pushIncoming(conv, { from: m.sender, userId: m.userId, text: norm.text, messageId: m.messageId, media: savedMedia });
      conv.lastIncomingAt = Date.now();
      saveState();
      log(`[recv] ${m.key} ${m.sender}: ${norm.text.slice(0, 60)}`);
      // 她自己的心情跟着事走（模型判断这句话意味着什么，不靠关键词）
      void judgeMoodEvent(norm.text).then((ev) => {
        if (ev && ev !== 'none') {
          mood.on(ev, { note: norm.text.slice(0, 20) });
          log(`[mood] ${ev} → ${mood.text() || '回平常'}`);
        }
      }).catch(() => {});

      schedule(m.key, { direct });
    })().catch((e) => {
      log('[inbox] 处理失败', e?.message ?? e);
      void reporter?.report('E003', `inbox ${Reporter.describe(e)}`);
    });
  },
});


// ── 配置热加载（改 config.json 不用重启）──────────────
function watchConfig() {
  const file = path.join(ROOT, 'config.json');
  let lastMtime = 0;
  try { lastMtime = fs.statSync(file).mtimeMs; } catch {}
  setInterval(() => {
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs === lastMtime) return;
      lastMtime = st.mtimeMs;
      const next = JSON.parse(fs.readFileSync(file, 'utf8'));
      // 只热更"行为"这一类；端口/白名单这类结构性改动还是要重启
      const hot = ['behavior', 'guard', 'memory', 'people', 'identity'];
      for (const k of hot) if (next[k] !== undefined) cfg[k] = next[k];
      prompt.cfg = cfg;
      log(`[config] 热加载完成（${hot.filter((k) => next[k] !== undefined).join('/')}）`);
    } catch (e) {
      log('[config] 热加载失败，保持旧配置：', e?.message ?? e);
    }
  }, 3000);
}
watchConfig();

// ── 她看见的东西也进记忆 ────────────────────────────────
const seenPath = path.join(STATE_DIR, 'seen.json');
let seen = {};
try { seen = JSON.parse(fs.readFileSync(seenPath, 'utf8')); } catch {}
function noteSeenOnce(kind, key, text, importance) {
  const sig = `${kind}|${String(text).slice(0, 120)}`;
  if (seen[sig]) return;
  seen[sig] = Date.now();
  try { fs.writeFileSync(seenPath, JSON.stringify(seen, null, 2), 'utf8'); } catch {}
  memory.appendSeen({ key, text, who: kind, importance });
  log(`[memory] 记下看到的：${kind} ${String(text).slice(0, 40)}`);
}

// B站简报：变了就记一条
function checkBiliBrief() {
  try {
    const p = path.join(ROOT, 'data', 'legacy', 'bili-brief.md');
    const t = fs.readFileSync(p, 'utf8').trim();
    if (t.length > 40) noteSeenOnce('B站', `private:${cfg.ownerQQ}`, t.slice(0, 260), 80);
  } catch {}
}
setInterval(checkBiliBrief, 10 * 60 * 1000);
setTimeout(checkBiliBrief, 5000);

// ── 成本统计 ────────────────────────────────────────────
const costPath = path.join(STATE_DIR, 'cost.json');
let cost = { day: '', turns: 0, promptChars: 0, replyChars: 0, seconds: 0, byKey: {} };
try { cost = { ...cost, ...JSON.parse(fs.readFileSync(costPath, 'utf8')) }; } catch {}
function trackCost({ key, promptChars, replyChars, seconds }) {
  const today = new Date().toISOString().slice(0, 10);
  if (cost.day !== today) { cost = { day: today, turns: 0, promptChars: 0, replyChars: 0, seconds: 0, byKey: {} }; }
  cost.turns += 1;
  cost.promptChars += promptChars;
  cost.replyChars += replyChars;
  cost.seconds += seconds;
  cost.byKey[key] ??= { turns: 0, chars: 0 };
  cost.byKey[key].turns += 1;
  cost.byKey[key].chars += promptChars + replyChars;
  try { fs.writeFileSync(costPath, JSON.stringify(cost, null, 2), 'utf8'); } catch {}
}

// ── 主动开口 ────────────────────────────────────────────
// 主动开口：按人配概率和门槛（妹妹高一些，主人低一些）
function proactiveProfileOf(key) {
  const table = cfg.behavior.proactiveByPerson || {};
  const id = String(key).split(':')[1];
  const hit = table[id] || {};
  const base = cfg.behavior.proactiveDefaults || {};
  return {
    probability: Number(hit.probability ?? base.probability ?? 0.22),
    idleMinutes: Number(hit.idleMinutes ?? base.idleMinutes ?? 30),
  };
}

function scheduleProactive() {
  const gap = 20 * 60 * 1000 + Math.random() * 40 * 60 * 1000;
  setTimeout(async () => {
    try {
      const allowed = (cfg.allow.private || []).map(String);
      // 收集够资格的，按概率加权挑一个（不是谁先撞上就谁）
      const candidates = [];
      for (const [key, conv] of Object.entries(state.conversations)) {
        if (!allowed.includes(String(key).split(':')[1])) continue;
        const p = proactiveProfileOf(key);
        const now = Date.now();
        // 主动消息要冷却：她发过之后对方的 lastIncomingAt 不会变，
        // 只用 idle 判断会让她每个检查周期都够条件（实测 22 分钟连发两次）
        const cooldown = cfg.behavior.proactiveCooldownMs ?? 2 * 3600 * 1000;
        if (now - (conv.lastProactiveAt || 0) < cooldown) continue;
        const idle = now - Math.max(conv.lastIncomingAt || 0, conv.lastProactiveAt || 0);
        if (idle < p.idleMinutes * 60 * 1000) continue;
        if (p.probability <= 0) continue;
        candidates.push({ key, idle, weight: p.probability });
      }
      if (!candidates.length) {
        scheduleProactive();
        return;
      }
      const total = candidates.reduce((a, c) => a + c.weight, 0);
      let roll = Math.random() * total;
      let pick = candidates[candidates.length - 1];
      for (const c of candidates) {
        roll -= c.weight;
        if (roll <= 0) { pick = c; break; }
      }
      // 权重只决定"挑谁"；只有一个候选时它必然被选中，等于没有概率。
      // 所以挑完之后还要过一道绝对概率闸：这才是配置里 probability 的本来意思。
      if (Math.random() >= pick.weight) {
        log(`[proactive] ${pick.key} 闲了 ${Math.round(pick.idle / 60000)} 分钟，这次摇到不开口（p=${pick.weight}）`);
        scheduleProactive();
        return;
      }
      log(`[proactive] ${pick.key} 闲了 ${Math.round(pick.idle / 60000)} 分钟（p=${pick.weight}），开口`);
      if (pick.idle > 3 * 3600 * 1000) mood.on('ignored', { note: '几个钟头没人说话' });
      await react(pick.key, { proactive: true });
    } catch (e) {
      log('[proactive 失败]', e?.message ?? e);
    }
    scheduleProactive();
  }, gap);
}

// 每天凌晨整理一次记忆（跟 SurfCore 一样在 4 点做遗忘整理）
function scheduleConsolidate() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(4, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  setTimeout(() => {
    try {
      const r = memory.consolidate();
      log(`[memory] 整理完成：留下 ${r.kept} 条，忘掉 ${r.dropped} 条`);
    } catch (e) {
      log('[memory] 整理失败', e?.message ?? e);
    }
    scheduleConsolidate();
  }, next - now);
}
scheduleConsolidate();

// 黑话：每 6 小时从记忆里挖一次候选，学到新的就写进记忆
async function learnSlang() {
  try {
    const rows = memory.all();
    const learned = await slang.learn(rows, {
      min: 3,
      max: 3,
      onLearned: ({ term, meaning, count }) => {
        memory.appendSeen({ key: `private:${cfg.ownerQQ}`, text: `「${term}」= ${meaning}（群里说过 ${count} 次）`, who: '说法', importance: 50 });
      },
    });
    if (learned.length) log(`[slang] 这次学到 ${learned.length} 个词`);
  } catch (e) {
    log('[slang] 学习失败', e?.message ?? e);
  }
}
setInterval(() => { void learnSlang(); }, 6 * 3600 * 1000);
setTimeout(() => { void learnSlang(); }, 30000);

// 新闻：自己抓、自己写进记忆。时效性强，不能等人喂。
async function pullNews(reason = '定时') {
  try {
    const r = await refreshNews({ dsh, memory, root: ROOT, key: `private:${cfg.ownerQQ}`, log, limit: 6 });
    if (r.imported) log(`[news] ${reason}：写入 ${r.imported} 条（抓到 ${r.fetched}）`);
  } catch (e) {
    log('[news] 失败：', e?.message ?? e);
  }
}
setTimeout(() => { void pullNews('启动'); }, 150 * 1000);
setInterval(() => { void pullNews('定时'); }, 2 * 3600 * 1000);

// 每周让她自己去读一批真人对话，重新总结"怎么说话"
function learnFromRealPeople(reason = '每周') {
  try {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'read-forum.mjs')], {
      cwd: ROOT,
      env: { ...process.env, DSH_WEB_URL: dshBaseUrl },
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    log(`[forum] ${reason}：让她去读真人对话（pid ${child.pid}）`);
  } catch (e) {
    log('[forum] 拉起失败：', e?.message ?? e);
  }
}
setTimeout(() => {
  if (!fs.existsSync(path.join(ROOT, 'data', 'learned-comfort.md'))) learnFromRealPeople('首次');
}, 10 * 60 * 1000);
setInterval(() => learnFromRealPeople('每周'), 7 * 24 * 3600 * 1000);

// 卡死看门狗：一轮超过 5 分钟没结束，强制释放，否则后面所有消息永久排队
setInterval(() => {
  for (const [key, at] of [...busySince.entries()]) {
    const mins = Math.round((Date.now() - at) / 60000);
    if (Date.now() - at < 5 * 60 * 1000) continue;
    log(`[stuck] ${key} 一轮卡了 ${mins} 分钟，强制释放`);
    busy.delete(key);
    busySince.delete(key);
    queued.delete(key);
    statusMod.mark('failed', 'bridge', `${key} 一轮卡死 ${mins} 分钟，已释放`);
  }
}, 60 * 1000);

// 图片也跟着记忆散：超过保留期的删掉，消息上的引用一起清
function cleanupMedia() {
  const keep = cfg.behavior.mediaKeepMs ?? 3 * 24 * 3600 * 1000;
  const dir = path.join(STATE_DIR, 'media');
  let removed = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > keep) { fs.unlinkSync(p); removed += 1; }
      } catch {}
    }
  } catch {}
  // 消息上的引用一并清掉，否则状态文件会一直指着不存在的文件
  let refs = 0;
  for (const conv of Object.values(state.conversations || {})) {
    for (const m of conv.messages || []) {
      if (!Array.isArray(m.media) || !m.media.length) continue;
      const before = m.media.length;
      m.media = m.media.filter((r) => {
        try { return fs.existsSync(r.file) && Date.now() - (r.at || 0) <= keep; } catch { return false; }
      });
      refs += before - m.media.length;
    }
  }
  if (removed || refs) {
    saveState();
    log(`[media] 清理：删掉 ${removed} 张图、${refs} 条失效引用`);
  }
}
setTimeout(cleanupMedia, 120 * 1000);
setInterval(cleanupMedia, 12 * 3600 * 1000);

// 好奇心：定期从没问过的记忆里长出新问题（想聊会长，想问不该停着）
async function growCuriosity() {
  try {
    const r = await growQuestions({ dsh, memory, root: ROOT, log, limit: 6, batch: 6 });
    if (r.asked) log(`[curiosity] 想问题：新问出 ${r.asked} 个`);
  } catch (e) {
    log('[curiosity] 失败：', e?.message ?? e);
  }
}
setTimeout(() => { void growCuriosity(); }, 90 * 1000);
setInterval(() => { void growCuriosity(); }, 2 * 3600 * 1000);

// 身份卡：每天重建一次
function rebuildIdentity() {
  try {
    const brief = prompt.biliBrief();
    refreshIdentityFile({ root: ROOT, cfg, biliBrief: brief, log });
  } catch (e) {
    log('[identity] 重建失败', e?.message ?? e);
  }
}
rebuildIdentity();
setInterval(rebuildIdentity, 24 * 3600 * 1000);

export { react, convOf, dsh, onebot, prompt };

if (!IS_MAIN) {
  // 被测试脚本导入：不自动连接、不启动循环
} else {
// 启动补历史：把桥接停着期间错过的消息捞回来
async function catchUpHistory() {
  const keys = [
    ...(cfg.allow.private || []).map((id) => `private:${id}`),
    ...(cfg.allow.groups || []).map((id) => `group:${id}`),
  ];
  for (const key of keys) {
   try {
    const conv = convOf(key);
    const lastAt = conv.lastIncomingAt || 0;
    const rows = await onebot.fetchHistory(key, 20);
    const missed = rows.filter((r) => !r.isSelf && r.time > lastAt);
    if (!missed.length) continue;
    const media = [];
    for (const r of missed) {
      // 跟实时消息走同一套处理
      const norm = await normalize(
        { message: r.rawSegments || [], sender: { nickname: r.from }, user_id: r.userId },
        { onebot, log },
      ).catch(() => null);
      const text = norm?.text || r.text;
      if (norm?.media?.length) media.push(...norm.media);
      if (text) pushIncoming(conv, { from: r.from, text, messageId: r.messageId });
    }
    if (media.length) {
      const seen = new Set();
      conv.pendingMedia = media.filter((m) => {
        const h = `${m.buffer.length}:${m.buffer.slice(0, 24).toString('hex')}`;
        if (seen.has(h)) return false;
        seen.add(h);
        return true;
      });
      log(`[catchup] ${key} 取到 ${conv.pendingMedia.length} 张图`);
    }
    conv.lastIncomingAt = Date.now();
    saveState();
    log(`[catchup] ${key} 补回 ${missed.length} 条（桥接停着期间的）`);
    if (missed.length) statusMod.mark('degraded', 'catchup', `${key} 桥接停着期间漏了 ${missed.length} 条`);
    if (missed.length) schedule(key, { direct: false });
    // 还有一种是"她的回复被拦掉/没发出去"，这里也一起补：来信晚于上次发出 = 没答上
    const unanswered = (conv.lastIncomingAt || 0) > (conv.lastSentAt || 0);
    if (unanswered && !missed.length) {
      log(`[catchup] ${key} 上一条还没答上，补一次`);
      schedule(key, { direct: false });
    }
   } catch (e) {
     // 一个会话补历史失败，不能连带其它会话一起停
     log(`[catchup] ${key} 补历史失败：${e?.message ?? e}`);
     statusMod.mark('degraded', 'catchup', `${key} 补历史失败`);
   }
  }
}

reporter = new Reporter({ onebot, ownerQQ: cfg.ownerQQ, log });
reporter.install();

// 上一轮有没有没闭合的（重启、断电、被 kill 时留下的）
for (const t of turnlog.open()) {
  const c = state.conversations && state.conversations[t.key];
  const mins = Math.max(1, Math.round((Date.now() - t.at) / 60000));
  if (c) c.interrupted = { at: t.at, id: t.id };
  log(`[interrupted] ${t.key} 上一轮没闭合（${mins} 分钟前开始）`);
  statusMod.mark('degraded', 'bridge', `${t.key} 上一轮被打断`);
}
if (state.conversations) saveState();

log('鱼油桥接启动');
log(`dryRun=${cfg.behavior.dryRun}，DSH=${dshBaseUrl}，QQ=${cfg.snowluma.wsUrl}`);
dsh.connect();
setTimeout(() => { if (cfg.snowluma.enabled !== false) void catchUpHistory(); }, 6000);
if (cfg.snowluma.enabled === false) {
  log('[qq] 已禁用 QQ 连接（SurfCore 正在占用 SnowLuma），只连 DSH');
} else {
  onebot.connect();
}

scheduleProactive();


process.on('SIGINT', () => { saveState(); log('退出'); process.exit(0); });
}
