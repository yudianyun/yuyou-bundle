/**
 * mood-judge.js — 用模型判断"对方这句话对她意味着什么"
 *
 * 为什么不用关键词：真人说话绕。
 *   "你倒挺会说话" 是夸，关键词抓不到
 *   "行吧，随你" 是冷，关键词也抓不到
 *
 * 一次调用，temperature 0，结果缓存。
 */

import { deepseekKey } from './vision.js';

const API = 'https://api.deepseek.com/chat/completions';
const CACHE = new Map();

function apiKey() {
  try {
    return deepseekKey?.() || '';
  } catch {
    return '';
  }
}

const SYSTEM = `判断一句话让听的人心里往哪边动。只输出 JSON：{"event":"..."}。

可选 event：
praised       被夸（夸她本人、她做的事、说的话）
teased        被说（说她笨、傻、烦、讨厌）
apologized    对方认错、道歉、服软
ignored       对方说很久没联系、很久没说话
praisedOther  对方夸别人（不是夸她）
tired         对方说累、困、撑不住、烦
playful       对方在闹、开玩笑、逗她
cold          对方冷淡、敷衍、随你、算了
return        对方隔了很久回来、想起来了
none          都不像

只输出 JSON，不要别的。`;

export async function judgeMoodEvent(text, { model = 'deepseek-flash' } = {}) {
  const key = String(text || '').slice(0, 200);
  if (!key.trim()) return 'none';
  if (CACHE.has(key)) return CACHE.get(key);

  const token = apiKey();
  if (!token) return 'none';

  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: key },
        ],
      }),
      signal: AbortSignal.timeout(12000),
    });
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content || '{}';
    const m = raw.match(/\{[\s\S]*\}/);
    const event = m ? (JSON.parse(m[0]).event || 'none') : 'none';
    CACHE.set(key, event);
    if (CACHE.size > 500) CACHE.delete(CACHE.keys().next().value);
    return event;
  } catch {
    return 'none';
  }
}
