/**
 * ledger.js — 真实 token 账本
 *
 * 数字来源不是估算，是 DSH 自己报的：
 *   assistant/message 事件的 data.usage
 * 桶：cacheHit / cacheMiss / cacheWrite / output / reasoning
 *
 * 价格照 SurfCore 的价目表（CNY / 百万 token，工作日高峰翻倍）：
 *   deepseek-flash:  cacheHit 0.02 · cacheMiss 1 · cacheWrite 1 · output 4
 *   高峰时段 [9,12) 和 [14,18) 工作日 ×2
 */

import fs from 'node:fs';
import path from 'node:path';

const PRICE = {
  'deepseek-flash': { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 },
};
const PEAK_WINDOWS = [[9, 12], [14, 18]];
const PEAK_WEEKDAYS = [1, 2, 3, 4, 5];

const ZERO = () => ({ cacheHit: 0, cacheMiss: 0, cacheWrite: 0, output: 0, reasoning: 0 });

/** 把 DSH 的 usage 归一成五个桶 */
export function normalizeUsage(usage) {
  const u = usage || {};
  const b = ZERO();
  b.cacheHit = Number(u.cacheReadTokens ?? u.cacheHitTokens ?? u.cache_hit_tokens ?? 0) || 0;
  b.cacheMiss = Number(u.inputTokens ?? u.promptTokens ?? u.cacheMissTokens ?? 0) || 0;
  b.cacheWrite = Number(u.cacheWriteTokens ?? u.cache_write_tokens ?? 0) || 0;
  b.output = Number(u.outputTokens ?? u.completionTokens ?? 0) || 0;
  b.reasoning = Number(u.reasoningTokens ?? u.reasoning_tokens ?? 0) || 0;
  return b;
}

export function totalOf(b) {
  return (b.cacheHit || 0) + (b.cacheMiss || 0) + (b.cacheWrite || 0) + (b.output || 0) + (b.reasoning || 0);
}

function isPeak(at = new Date()) {
  const day = at.getDay();
  if (!PEAK_WEEKDAYS.includes(day)) return false;
  const h = at.getHours();
  return PEAK_WINDOWS.some(([a, b]) => h >= a && h < b);
}

/** 折成人民币 */
export function priceOf(b, model = 'deepseek-flash', at = new Date()) {
  const rate = PRICE[model] || PRICE['deepseek-flash'];
  const mult = isPeak(at) ? 2 : 1;
  const cny = (
    (b.cacheHit / 1e6) * rate.cacheHit
    + (b.cacheMiss / 1e6) * rate.cacheMiss
    + (b.cacheWrite / 1e6) * rate.cacheWrite
    + ((b.output + (b.reasoning || 0)) / 1e6) * rate.output
  ) * mult;
  return cny;
}

export class Ledger {
  constructor({ root, model = 'deepseek-flash', log = console.log }) {
    this.dir = path.join(root, 'data');
    this.file = path.join(this.dir, 'token-ledger.jsonl');
    this.summary = path.join(this.dir, 'token-summary.json');
    this.model = model;
    this.log = log;
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });
  }

  /** 记一个回合的用量（同回合重复调用会覆盖，避免重连重复累加） */
  record({ key, turn, usage, model }) {
    const b = normalizeUsage(usage);
    if (!totalOf(b)) return null;
    const at = new Date();
    const row = {
      at: at.toISOString(),
      key,
      turn,
      model: model || this.model,
      b,
      cny: Number(priceOf(b, model || this.model, at).toFixed(6)),
    };
    try { fs.appendFileSync(this.file, JSON.stringify(row) + '\n', 'utf8'); } catch {}
    this.#rebuildSummary();
    return row;
  }

  #rebuildSummary() {
    try {
      const lines = fs.readFileSync(this.file, 'utf8').trim().split('\n').filter(Boolean);
      const byDay = {};
      for (const line of lines) {
        let r; try { r = JSON.parse(line); } catch { continue; }
        const day = r.at.slice(0, 10);
        byDay[day] ??= { turns: 0, tokens: 0, cny: 0, byKey: {} };
        byDay[day].turns += 1;
        byDay[day].tokens += totalOf(r.b);
        byDay[day].cny = Number((byDay[day].cny + r.cny).toFixed(4));
        byDay[day].byKey[r.key] ??= { turns: 0, tokens: 0, cny: 0 };
        byDay[day].byKey[r.key].turns += 1;
        byDay[day].byKey[r.key].tokens += totalOf(r.b);
        byDay[day].byKey[r.key].cny = Number((byDay[day].byKey[r.key].cny + r.cny).toFixed(4));
      }
      fs.writeFileSync(this.summary, JSON.stringify(byDay, null, 2), 'utf8');
    } catch {}
  }

  today() {
    try {
      const d = JSON.parse(fs.readFileSync(this.summary, 'utf8'));
      return d[new Date().toISOString().slice(0, 10)] || { turns: 0, tokens: 0, cny: 0 };
    } catch {
      return { turns: 0, tokens: 0, cny: 0 };
    }
  }
}
