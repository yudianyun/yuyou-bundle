/**
 * slang.js — 黑话：从自己的聊天里长出来，定义存进记忆
 *
 * SurfCore 的做法是「挖候选 → 让模型查意思 → 每 8 小时复核」。
 * 我们做个够用的：
 *   1. 从记忆里统计「整条发出去的短话」（2~6 字，≥3 次）
 *   2. 还没定义过的，问一次模型要一句话解释
 *   3. 定义写进记忆（importance 50），下次直接能用
 *
 * 这就是记忆的一部分——她"知道这个词在这个群里什么意思"。
 */

import fs from 'node:fs';
import path from 'node:path';
import { deepseekKey } from './vision.js';

export class Slang {
  constructor({ root, log = console.log }) {
    this.dir = path.join(root, 'data');
    this.file = path.join(this.dir, 'slang.json');
    this.log = log;
    this.defs = {};
    try { this.defs = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {}
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });
  }

  save() {
    try { fs.writeFileSync(this.file, JSON.stringify(this.defs, null, 2), 'utf8'); } catch {}
  }

  /** 从记忆里统计候选词（整条短消息，出现 ≥min 次） */
  mine(memoryRows, { min = 3, maxTerms = 20 } = {}) {
    const counts = new Map();
    for (const r of memoryRows) {
      if (r.seen) continue;
      const t = String(r.text || '').trim();
      if (t.length < 2 || t.length > 6) continue;
      if (/^[\p{P}\s]+$/u.test(t)) continue;
      counts.set(t, (counts.get(t) || 0) + 1);
    }
    return [...counts.entries()]
      .filter(([t, n]) => n >= min && !this.defs[t])
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxTerms);
  }

  /** 问一次模型：这个词在这个群里一般什么意思 */
  async define(term, samples = []) {
    const key = deepseekKey();
    if (!key) return '';
    const body = {
      model: 'deepseek-flash',
      messages: [{
        role: 'user',
        content: `中文网络聊天里「${term}」一般是什么意思？用一句不超过 20 字的话说清，不要客套。${samples.length ? `\n出现场景：${samples.slice(0, 3).join(' / ')}` : ''}`,
      }],
    };
    try {
      const res = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) return '';
      const d = await res.json();
      return String(d?.choices?.[0]?.message?.content || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    } catch {
      return '';
    }
  }

  /** 学一批：返回新学到的词 */
  async learn(memoryRows, { min = 3, max = 5, onLearned } = {}) {
    const candidates = this.mine(memoryRows, { min, maxTerms: max });
    const learned = [];
    for (const [term, count] of candidates) {
      const why = await this.define(term);
      if (!why) continue;
      this.defs[term] = { meaning: why, count, at: new Date().toISOString() };
      learned.push({ term, why });
      this.log(`[slang] 学会了「${term}」：${why}`);
      onLearned?.({ term, meaning: why, count });
    }
    if (learned.length) this.save();
    return learned;
  }

  /** 注入用：已知的词 */
  text(limit = 8) {
    const rows = Object.entries(this.defs).slice(-limit);
    if (!rows.length) return '';
    return rows.map(([t, d]) => `${t}：${d.meaning}`).join('；');
  }
}
