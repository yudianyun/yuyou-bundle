/**
 * curiosity.js — 让「想问」跟着记忆长
 *
 * 「想聊」会随着读过/想过/知道不断增加，"想问"却只停在当初生成的那 70 条。
 * 好奇心不该是固定清单：读到新东西，就该冒出新问题。
 *
 * 做法：定期挑几条还没"问过"的记忆，让模型替她把问题想出来，写回记忆。
 * 不是模板拼接——模板问出来的都是"你怎么看"，她不会那样开口。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const LAYERS = ['读过', '知道', '想过', '学会'];

function sigOf(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12);
}

/**
 * @param {{dsh: object, memory: object, root: string, log?: Function, limit?: number, batch?: number}} opts
 * @returns {Promise<{asked: number, skipped: number}>}
 */
export async function growQuestions({ dsh, memory, root, log = () => {}, limit = 6, batch = 6 }) {
  const statePath = path.join(root, 'data', 'curiosity-state.json');
  let state = { done: {} };
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {}
  state.done ??= {};

  const rows = memory.all().filter((r) => LAYERS.includes(r.who) && String(r.text || '').length >= 12);
  const fresh = rows.filter((r) => !state.done[sigOf(r.text)]);
  if (!fresh.length) return { asked: 0, skipped: 0 };

  // 优先最近的：新读进来的东西最容易勾起问题
  fresh.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0));
  const picked = fresh.slice(0, Math.min(limit, batch));
  log(`[curiosity] 从 ${fresh.length} 条未问过的记忆里挑 ${picked.length} 条起问题`);

  const list = picked.map((r, i) => `${i + 1}. [${r.who}] ${String(r.text).slice(0, 120)}`).join('\n');
  const ask = [
    '下面是我记住的几件事。对每一条，替我想一个我真的会问出口的问题。',
    '',
    list,
    '',
    '要求：',
    '- 一句话，≤30 字，像随口问的，不是问卷',
    '- 扣住那条内容里具体的东西，别问"你怎么看"这种空话',
    '- 是问对方的（他可能知道，也可能不知道），不是自问自答',
    '- 只要 JSON 数组：[{"i":序号,"ask":"问题"}]，不要别的字',
  ].join('\n');

  let got = null;
  try {
    const r = await dsh.turn(`curiosity:${Math.floor(Date.now() / 1000)}`, ask, { timeoutMs: 120000 });
    const text = String(r.text || r);
    const a = text.indexOf('[');
    const b = text.lastIndexOf(']');
    got = a >= 0 && b > a ? JSON.parse(text.slice(a, b + 1)) : null;
  } catch (e) {
    log('[curiosity] 生成失败：' + (e.message || e));
    return { asked: 0, skipped: fresh.length };
  }
  if (!Array.isArray(got)) {
    log('[curiosity] 返回不是 JSON，这次不写');
    return { asked: 0, skipped: fresh.length };
  }

  let asked = 0;
  for (const g of got) {
    const idx = Number(g.i) - 1;
    const src = picked[idx];
    if (!src || !g.ask) continue;
    const q = String(g.ask).slice(0, 60);
    // 出处能认出来就带上书名，问的时候她说得出是哪本书
    const book = (String(src.text).match(/^《([^》]+)》/) || [])[1];
    const line = book ? `《${book}》——想问：${q}` : `想问：${q}`;
    try {
      memory.append({ key: src.key || '', who: '想问', text: line.slice(0, 160), isSelf: false });
      asked += 1;
    } catch {}
    state.done[sigOf(src.text)] = Date.now();
  }

  try {
    fs.writeFileSync(statePath, JSON.stringify(state, null, 1), 'utf8');
  } catch {}
  log(`[curiosity] 新问出 ${asked} 个问题`);
  return { asked, skipped: fresh.length - asked };
}
