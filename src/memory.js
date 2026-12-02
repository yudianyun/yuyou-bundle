/**
 * memory.js — 记忆：她的（向量/热度）和 SurfCore 的（清晰度/遗忘）合起来
 *
 * 两边各有一半：
 *   我们有  向量检索、热度排序、语义召回
 *   它有一套  重要度打分、清晰度衰减、定时遗忘、注入预算
 *
 * 合成一个：一条记忆 = 原文 + 重要度 + 创建时间 + 最后提到时间 + 提到次数
 *   重要度：情绪词 / 第一次 / 承诺 / 冲突 / 主人相关 加权
 *   清晰度：按时间和重要度算 —— vivid / clear / fuzzy / trace / forgotten
 *   遗忘：每天整理一次，forgotten 的删掉；主人且重要度高的一直留着
 *   注入：按 清晰度×热度 排序，在字数预算内取
 */

import fs from 'node:fs';
import path from 'node:path';

const DAY = 24 * 3600 * 1000;

// 情绪与事件信号（参考 SurfCore 的判据）
const STRONG = /喜欢|想念|想你|舍不得|难过|委屈|哭|心疼|感动|害怕|孤单|抱歉|对不起|谢谢|抱抱|亲亲|陪伴|永远|最爱|在乎|重要/g;
const MEDIUM = /开心|高兴|笑死|可爱|温柔|生气|烦|郁闷|害羞|讨厌|夸|凶|累|困|饿|紧张|激动/g;
const FIRST = /第一次|初次|头一次|最早|最开始|认识你|刚认识|纪念日|第一天/;
const PROMISE = /答应|约定|说好|以后|下次|记得|不要忘|别忘了|发誓|保证|我会/;
const CONFLICT = /吵架|生气|道歉|对不起|和好|误会|不理你|冷战|凶你|原谅/;

export const CLARITY = ['vivid', 'clear', 'fuzzy', 'trace', 'forgotten'];
export const CLARITY_CN = { vivid: '清晰', clear: '清楚', fuzzy: '模糊', trace: '只剩影子', forgotten: '忘了' };

export class Memory {
  constructor({ root, config }) {
    this.dir = path.join(root, 'data');
    this.file = path.join(this.dir, 'memory.jsonl');
    this.log = config.log || console.log;
    this.ownerQQ = String(config.ownerQQ || '');
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });
  }

  /** 打重要度：0~100 */
  scoreImportance(text, { key, isSelf }) {
    const t = String(text || '');
    let score = 30;
    score += Math.min(30, (t.match(STRONG) || []).length * 10);
    score += Math.min(18, (t.match(MEDIUM) || []).length * 6);
    if (FIRST.test(t)) score += 20;
    if (PROMISE.test(t)) score += 15;
    if (CONFLICT.test(t)) score += 15;
    if (t.length >= 12) score += 5;
    // 和主人相关：加分，且保底不遗忘
    if (String(key).includes(this.ownerQQ)) score += 12;
    if (isSelf) score -= 3; // 她自己的话略低于对方说的
    return Math.max(5, Math.min(100, score));
  }

  /** 清晰度：越老越淡，重要度高的一直清楚 */
  clarityOf(entry, now = Date.now()) {
    const ageDays = (now - Date.parse(entry.at)) / DAY;
    const imp = Number(entry.importance) || 30;
    // 重要度越高，衰减越慢（半衰期 7 天起步，最多到 60 天）
    const halfLife = 7 + (imp / 100) * 53;
    const decayed = Math.exp(-ageDays / halfLife);
    if (decayed > 0.8) return 'vivid';
    if (decayed > 0.55) return 'clear';
    if (decayed > 0.3) return 'fuzzy';
    if (decayed > 0.12) return 'trace';
    return 'forgotten';
  }

  /** 她看见的东西：图、简报、外部内容。这不算"她说的"，但算"她经历的" */
  appendSeen({ key, text, who = '看到的', importance = 60 }) {
    const entry = {
      at: new Date().toISOString(),
      key,
      who,
      text: String(text).slice(0, 300),
      isSelf: false,
      seen: true,
      importance: Math.min(95, Math.max(35, importance)),
      hits: 1,
    };
    try { fs.appendFileSync(this.file, JSON.stringify(entry) + '\n', 'utf8'); } catch {}
    return entry;
  }

  /** 不该进记忆的：编造的现场、身体经历（记忆是长期的，存进去就会反复被翻出来） */
  static isContaminated(text) {
    return /面在锅里|锅里有|凉了自己热|给你煮|我昨天吃|我吃过|我剪过|我做过饭|我洗过/.test(String(text || ''));
  }

  append({ key, who, text, isSelf = false, importance }) {
    if (Memory.isContaminated(text)) return null;
    // 允许调用方直接给权重：撤回过的内容要压低，不能走默认打分
    const imp = Number.isFinite(Number(importance)) ? Math.max(5, Math.min(95, Number(importance))) : this.scoreImportance(text, { key, isSelf });
    const entry = {
      at: new Date().toISOString(),
      key,
      who,
      text: String(text).slice(0, 200),
      isSelf,
      importance: imp,
      hits: 1,
    };
    try {
      fs.appendFileSync(this.file, JSON.stringify(entry) + '\n', 'utf8');
    } catch {}
    return entry;
  }

  all() {
    try {
      return fs.readFileSync(this.file, 'utf8').trim().split('\n')
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** 每天整理一次：忘掉该忘的，合并重复的 */
  consolidate(now = Date.now()) {
    const rows = this.all();
    if (!rows.length) return { kept: 0, dropped: 0 };
    const out = [];
    const seen = new Map();
    let dropped = 0;
    for (const r of rows) {
      const clarity = this.clarityOf(r, now);
      const imp = Number(r.importance) || 30;
      const hits = Number(r.hits) || 1;
      const owner = String(r.key).includes(this.ownerQQ);
      // 主人且重要度 ≥65：永不遗忘
      if (owner && imp >= 65) { out.push(r); continue; }
      // 概率遗忘：越淡、越不重要、提得越少的，越可能被忘掉；
      // 但哪怕是「忘了」也留一线没忘的可能——人也会突然想起来。
      const base = { vivid: 0.01, clear: 0.05, fuzzy: 0.18, trace: 0.45, forgotten: 0.85 }[clarity] ?? 0.5;
      const rarity = 1 + 0.4 * (1 - imp / 100);      // 不重要 → 更容易忘
      const keep = 1 / (1 + 0.35 * (hits - 1));       // 反复提过 → 不容易忘
      let p = base * rarity * keep;
      // 问题会散：问不出口的东西，放得越久越淡；但概率要低，别把好奇心清成一片空白
      if (r.who === '学会' || r.who === '知道') {
        // 学到的东西也会旧：不复习就淡，被新总结覆盖才对
        const ageDays = Math.max(0, (now - Date.parse(r.at || 0)) / 86400000);
        p += Math.min(0.4, ageDays * 0.012);
        p = Math.min(0.55, p);
      }
      if (r.who === '想问' || r.who === '想聊') {
        const ageDays = Math.max(0, (now - Date.parse(r.at || 0)) / 86400000);
        p += Math.min(0.2, ageDays * 0.015);
        p = Math.min(0.35, p);
      }
      p = Math.min(0.95, Math.max(0, p));
      if (Math.random() < p) { dropped += 1; continue; }
      // 重复内容合并（同 key 同前缀），提到次数+1
      const sig = `${r.key}|${String(r.text).slice(0, 24)}`;
      if (seen.has(sig)) {
        const prev = seen.get(sig);
        prev.hits = (prev.hits || 1) + 1;
        continue;
      }
      seen.set(sig, r);
      out.push(r);
    }
    try {
      fs.writeFileSync(this.file, out.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    } catch {}
    return { kept: out.length, dropped };
  }

  /** 拼进提示词：按 清晰度×重要度×新鲜 排序，在预算内取 */
  injectText(key, { budgetChars = 2200, now = Date.now() } = {}) {
    const rows = this.all().filter((r) => r.key === key);
    if (!rows.length) return '';
    const scored = rows.map((r) => {
      const clarity = this.clarityOf(r, now);
      const cw = { vivid: 1, clear: 0.8, fuzzy: 0.5, trace: 0.25, forgotten: 0 }[clarity];
      const age = (now - Date.parse(r.at)) / DAY;
      const fresh = Math.exp(-age / 21);
      const score = cw * 0.6 + (Number(r.importance) / 100) * 0.3 + fresh * 0.1;
      return { r, clarity, score };
    }).sort((a, b) => b.score - a.score);

    const lines = [];
    let used = 0;
    for (const { r, clarity } of scored) {
      const line = `${r.who}：${r.text}（${CLARITY_CN[clarity]}）`;
      if (used + line.length + 1 > budgetChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }
}
