/**
 * claims.js — 她说"我做了 X"的识别
 *
 * 刻意保守：宁少报，不误报。
 * 漏一条只是少一次核对；误报一次，状态里的 degraded 就变成狼来了。
 *
 * 否定优先：出现"没画 / 不记得 / 忘了"就当没声称。
 */

export const CLAIM_RULES = [
  { kind: '画', re: /(画好|画完|画了|画一张|画张)/, neg: /(没画|画不出|不画|画不像)/ },
  { kind: '记', re: /(记下|记好|记住|记在)/, neg: /(不记得|没记|记不住|忘了|别记)/ },
  { kind: '写', re: /(写进|写了|写下|写好了)/, neg: /(没写|写不出|别写)/ },
  { kind: '日记', re: /日记/, neg: /(不写日记|没写日记|日记里没有)/ },
  { kind: '说说', re: /(发到空间|发说说|发了说说)/, neg: /(没发|发不出)/ },
  { kind: '发给你', re: /(发给你了|发出去了|发你了)/, neg: /(没发|发不出)/ },
  { kind: '改自己', re: /(改了自己|写进自己|划掉了|删掉了)/, neg: /(没划|没改|划不掉)/ },
];

export function claimsOf(text) {
  const t = String(text || '');
  return CLAIM_RULES.filter((r) => r.re.test(t) && !r.neg.test(t)).map((r) => r.kind);
}
