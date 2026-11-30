/**
 * mood.js — 她的心情会变，但只跟着发生的事变
 *
 * 原则：
 *   - 不替她决定"现在该高兴还是难过"
 *   - 只记"发生了什么事"，心情按事情推
 *   - 会自己回落（半小时不回消息，情绪淡一半）
 *
 * 数据：data/mood.json
 *   { label, intensity(0-1), since, why, history[] }
 */

import fs from 'node:fs';
import path from 'node:path';

// 事件 → 心情倾向（不是判定，只是推一把）
const EVENTS = {
  praised:      { label: '有点高兴',   delta: +0.22, why: '被夸了' },
  teased:       { label: '有点恼',     delta: -0.15, why: '被逗了' },
  apologized:   { label: '软下来',     delta: +0.18, why: '对方认错' },
  ignored:      { label: '有点闷',     delta: -0.20, why: '半天没回' },
  praisedOther: { label: '心里发酸',   delta: -0.12, why: '夸别人去了' },
  tired:        { label: '跟着沉',     delta: -0.10, why: '对方说累' },
  playful:      { label: '跟着轻',     delta: +0.12, why: '对方在闹' },
  cold:         { label: '有点凉',     delta: -0.16, why: '被冷着' },
  lateNight:    { label: '有点乏',     delta: -0.08, why: '太晚了' },
  return:       { label: '松一口气',   delta: +0.15, why: '人回来了' },
};

const BASE = '平常';

export class Mood {
  constructor({ root, config = {}, log = console.log }) {
    this.path = path.join(root, 'data', 'mood.json');
    this.log = log;
    this.halfLifeMs = (config.behavior?.moodHalfLifeMinutes ?? 40) * 60 * 1000;
    this.state = { label: BASE, intensity: 0, since: Date.now(), why: '', history: [] };
    try {
      const raw = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      this.state = { ...this.state, ...raw };
    } catch {}
  }

  save() {
    try {
      this.state.history = (this.state.history || []).slice(-30);
      fs.writeFileSync(this.path, JSON.stringify(this.state, null, 1), 'utf8');
    } catch (e) {
      this.log('[mood] 写盘失败', e?.message ?? e);
    }
  }

  /** 时间过去，情绪往回落 */
  decay(now = Date.now()) {
    const elapsed = now - (this.state.since || now);
    if (elapsed <= 0) return;
    const factor = Math.pow(0.5, elapsed / this.halfLifeMs);
    const next = this.state.intensity * factor;
    if (Math.abs(next - this.state.intensity) > 0.02) {
      this.state.intensity = Number(next.toFixed(2));
      this.state.since = now;
      if (this.state.intensity < 0.05) {
        this.state.label = BASE;
        this.state.why = '';
      }
    }
  }

  /** 发生了一件事 */
  on(event, { note = '', now = Date.now() } = {}) {
    const e = EVENTS[event];
    if (!e) return;
    this.decay(now);
    const intensity = Math.min(1, Math.max(-1, this.state.intensity + e.delta));
    this.state = {
      label: e.label,
      intensity: Number(intensity.toFixed(2)),
      since: now,
      why: note || e.why,
      history: [...(this.state.history || []), { at: now, event, label: e.label, why: note || e.why }],
    };
    this.save();
  }

  /** 给提示词的两行（她自己的状态，不是指令） */
  text() {
    this.decay();
    if (this.state.label === BASE || Math.abs(this.state.intensity) < 0.05) return '';
    const mins = Math.max(1, Math.round((Date.now() - this.state.since) / 60000));
    return `${this.state.label}（${mins} 分钟前因为：${this.state.why}）`;
  }
}
