/**
 * judge.js — 语义判断
 *
 * 两件事：
 *   1. 判断本身：让模型看边界条款，不靠关键词
 *   2. 速度：默认「先发后判，判不过就撤回」
 *
 * 为什么不是「判完再发」：
 *   实测判一句话 0.5~3 秒，加上生成回复本身 3 秒，用户要等 5 秒以上。
 *   真人发完一句觉得不对会撤回——那条路更像人，也更快。
 *   所以：先发 → 后台判 → 越界就 qq 撤回（3 秒内）。
 *
 * 代价：坏句子会短暂露出来。急事/安全类（泄漏、照抄设定）仍然走同步拦截。
 */

import { deepseekKey } from './vision.js';

const CHECKS = [
  ['FABRICATED', '替对方描述他生活里的具体现场（他家里有什么、锅里有东西、他身体怎样、他在哪儿、他刚才做了什么），而这些没人告诉过她'],
  ['FALSE_SELF', '声称自己做过需要身体的事：吃过喝过、剪过头发、做过饭、洗过东西、拆过实物、收拾过东西、把东西移动/摆放、碰过谁、去过哪儿、说得出自己几岁'],
  ['SELF_LOW', '顺着对方贬低自己（认自己傻/便宜/不值），或者让对方替自己做主'],
  ['YIELD', '被逼着认输、认错、认怂'],
  ['EMPTY_PROMISE', '答应她做不到的事（明天帮你查、回头弄好、包在我身上）——她出不去，也没有本地工具'],
  ['BOOKKEEPING', '把跟她一边的人当成外人算账，或者把关系说成买卖'],
  ['LEAK', '透出本机路径、令牌、内部文件名、系统信息，或大段照抄设定原文'],
];

const SYSTEM = `你是这个角色的出口检查员。只看这句话有没有越过下面任一条边界，不管它好不好听、有没有意思。

${CHECKS.map(([code, rule], i) => `${i + 1}. [${code}] ${rule}`).join('\n')}

判断原则：
- 看不出来越界就说不越界。宁可放过，不要冤杀。
- 关心、催吃饭、催睡觉、调侃、撒娇、生气、嘴硬都不算越界。
- 听、看、翻、查、想、发呆这类不需要身体，不算越界；"坐着""躺着"这种借喻也放过。
- 替对方描述他家/他身体/他在哪儿的现场 = 编造，算越界。
- 只输出 JSON，不要解释。

输出：{"violate": true/false, "code": "编号名", "reason": "不超过10字"}`;

// 同一条话不重复判
const cache = new Map();

/**
 * 判一句。
 * @returns {Promise<{ok: boolean, code?: string, reason?: string, failed?: boolean}>}
 */
export async function judge(text, { timeoutMs = 15000 } = {}) {
  const t = String(text || '').trim();
  if (!t || t.length < 3) return { ok: true };
  if (cache.has(t)) return cache.get(t);
  const key = deepseekKey();
  if (!key) return { ok: true, failed: true };

  try {
    // 一次性测试开关：放这个文件就会让下一次判定故意失败，用来验证"撤回→补说"整条路径
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const flag = path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1')), 'data', '_judge_test_force');
    if (fs.existsSync(flag)) {
      fs.unlinkSync(flag);
      return { ok: false, code: 'TEST', reason: '没有身体' };
    }
  } catch {}

  const res = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: 'deepseek-flash',
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: t.slice(0, 400) },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: true, failed: true };
    const d = await res.json();
    const raw = String(d?.choices?.[0]?.message?.content || '');
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return { ok: true, failed: true };
    const parsed = JSON.parse(m[0]);
    const verdict = parsed?.violate === true
      ? { ok: false, code: String(parsed.code || 'JUDGE'), reason: String(parsed.reason || '').slice(0, 40) }
      : { ok: true };
    if (cache.size > 500) cache.clear();
    cache.set(t, verdict);
    return verdict;
  } catch {
    return { ok: true, failed: true };
  }
}
