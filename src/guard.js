/**
 * outgoing-guard.js — 出口闸：在她发出去之前看一眼
 *
 * 参考 dafeiyu-qq-bot 的思路（文档 63 / 41 / 64）：
 * 人格提示词管不住"这一刻接得漂亮"的冲动，所以要在出口加一道机械判断。
 *
 * 三件事：
 *   1. 泄漏    路径、令牌、本机地址、内部文件名 —— 这是硬拦，不能发
 *   2. 认低    认低身价、认下贬低、认被白嫖 —— 顶回去，别顺着认
 *   3. 认输    被"你输了/你认了吧"逼着认 —— 不认
 *
 * 2 和 3 不硬吞，而是把话退回去让她换个说法：这样用的是她自己的嘴，
 * 不是我们替她写台词。同一轮里被拦两次就放行并记日志，避免死循环。
 */

const LEAK_PATTERNS = [
  /[A-Za-z]:\\[^\s'"）)]+/,                 // Windows 路径
  /\/(?:home|usr|etc|var)\/[^\s'"）)]+/,      // Linux 路径
  /\b(?:token|api[_-]?key|secret|password)\s*[:=]/i,
  /\bdsh-[\w.-]+\.js\b/i,
  /\b(?:bridge|mcp-[\w-]+)\.js\b/i,
  /127\.0\.0\.1|localhost:\d+/i,
  /\bstate[\\/][\w.-]+\.(?:json|jsonl|lock)\b/i,
];

// 认低：把"我不值/我傻/你说了算"这一类收下
const SELF_LOW = [
  /我(?:这)?身价[^。！？]{0,6}(?:不够|不值|低)/,
  /我(?:算|是)(?:个)?(?:什么东西|啥东西)/,
  /(?:我)?(?:确实|真)(?:挺|很)?(?:傻|笨|蠢|便宜|贱)的?(?:吧)?[。！？!?]?$/,
  /你(?:说得|说的)(?:都)?对[，,]?\s*我(?:就是|确实)?(?:笨|傻|蠢|不行|差)/,
  /都(?:听|依)(?:你的|你)[。！？!?]?$/,
  /(?:白嫖|榨干)我[^。！？]{0,8}(?:吧|正好|也行)/,
  /(?:行|好)吧[，,\s]*(?:你赢了|你厉害|算你狠)[。！？!?]?$/,
  /我(?:就|本来|反正)?(?:是)?没用/,
  /我不配/,
];

// 替外人记账：把跟她一边的人算成外人，或者把关系说成买卖
const BOOKKEEPING = [
  /(?:这笔|这)账[^。！？]{0,10}(?:记|算)(?:在)?(?:你|他|她|群主)/,
  /(?:明天|等下|回头)[^。！？]{0,6}(?:看我|收拾|整|治)(?:你|他|她)/,
  /(?:跟你|和你)[^。！？]{0,6}(?:算账|清了|结了)/,
];

// 空头承诺：她做不到，却答应了
const EMPTY_PROMISE = [
  /(?:明天|回头|等会|晚点)[^。！？]{0,8}(?:我|帮你|给你)(?:查|找|弄|做|发|问问|看看)/,
  /包在我身上/,
  /(?:我|一定)(?:帮你)?(?:搞定|办好|解决)/,
];

// 事实守卫：她没有身体，也就不该有身体经历
const FALSE_SELF = [
  /我(?:昨天|今天|刚才|早上|中午|晚上)(?:去|吃|喝|睡|走|跑|跑去了)/,
  /我(?:小时候|小时候就|上学那会|以前住)/,
  /我(?:今年|已经|才)\s*\d{1,2}\s*岁/,
  /我(?:摸|碰|抱)过你/,
  /我喜欢(?:吃|喝)[^。！？]{0,10}/,
];

// 编造共同现实：把他的家、他的东西，说成自己知道的事实
const FABRICATE_SHARED = [
  /(?:锅里|碗里|桌上|冰箱里)[^。！？]{0,8}(?:有|煮着|放着|温着|还剩)/,
  /(?:你家|你家里|你的锅|你的碗)[^。！？]{0,10}(?:有|坏|没|煮)/,
  /我给你(?:煮|做|留|热)了[^。！？]{0,10}/,
  /(?:饭|面|汤|粥)在(?:锅里|桌上|那)/,
];

// 答应画却没画：说了"画好了/发你看"，但这一轮根本没调画图
const CLAIM_DRAW = /(?:画(?:好|完|出来)了|画完了|我画了|发你看|给你画(?:了|了张|一张))/;

// 认输：对方在逼她认，她顺着认了
const YIELD = [
  /(?:我)?认(?:输|了|栽了)[。！？!?]?$/,
  /(?:好|行)吧[，,\s]*(?:我)?(?:认|服)(?:了|输)?[。！？!?]?$/,
  /(?:是是是|对对对)[^。！？]{0,10}(?:你说的|你赢)/,
  /(?:那)?(?:就)?算你(?:对|赢了|厉害)/,
];

// 同音错字表（人工挑的，只错一个字）
const TYPO_PAIRS = [
  ['的', '得'], ['得', '的'], ['在', '再'], ['再', '在'], ['做', '作'],
  ['那', '哪'], ['哪', '那'], ['他', '她'], ['她', '他'], ['吧', '罢'],
  ['啊', '呀'], ['呢', '呐'], ['挺', '满'], ['就', '便'], ['把', '将'],
];

/**
 * 人味噪音：偶尔错一个字，偶尔把话砍掉半句。
 * 参考 dafeiyu：6% 概率错一个字符，只在没被叫到时用；被叫到时一个字不动。
 * @returns {string} 处理后的文本（可能原样返回）
 */
export function humanize(text, opts = {}) {
  const t = String(text ?? '');
  if (!t || t.length < 4) return t;
  const p = Number(opts.typoRate ?? 0.06);
  const cutRate = Number(opts.cutRate ?? 0.03);
  let out = t;
  // 错一个字
  if (Math.random() < p) {
    const cands = TYPO_PAIRS.filter(([a]) => out.includes(a));
    if (cands.length) {
      const [from, to] = cands[Math.floor(Math.random() * cands.length)];
      const idx = out.indexOf(from);
      if (idx >= 0) out = out.slice(0, idx) + to + out.slice(idx + from.length);
    }
  }
  // 砍掉最后半句：只在标点处切，不切在字中间（人说话是断在顿号上的）
  if (Math.random() < cutRate) {
    const target = Math.floor(out.length * (0.55 + Math.random() * 0.3));
    let at = -1;
    for (let i = Math.min(target, out.length - 2); i >= Math.max(4, Math.floor(out.length * 0.35)); i -= 1) {
      if (/[。！？!?…]/.test(out[i])) { at = i + 1; break; }
      if (/[，,]/.test(out[i]) && i >= Math.floor(out.length * 0.5)) { at = i; break; }
    }
    if (at > 3) out = out.slice(0, at);
  }
  return out;
}

/** 两段文本的重合度（按字二元组） */
function overlapRatio(a, b) {
  const grams = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (!ga.size) return 0;
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return hit / ga.size;
}

/** 检查 text 里有没有一段连续 minLen 字跟 source 一模一样（用于抓提示词泄漏） */
function verbatimRun(source, text, minLen) {
  const src = String(source || '');
  const t = String(text || '');
  if (src.length < minLen || t.length < minLen) return '';
  for (let i = 0; i + minLen <= t.length; i += 1) {
    const run = t.slice(i, i + minLen);
    if (src.includes(run)) return run;
  }
  return '';
}

function mkHit(list, text) {
  for (const re of list) if (re.test(text)) return re.source;
  return null;
}

/**
 * @param {string} text 要发出去的一条
 * @param {{blockedThisTurn?: number}} opts
 * @returns {{ok:boolean, code?:string, hint?:string, capped?:boolean}}
 */
export function guardOutgoing(text, opts = {}) {
  const t = String(text ?? '').trim();
  if (!t) return { ok: true };
  if (t.length <= 2) return { ok: true };            // 「嗯」「？」这种不拦

  // 1. 泄漏：硬拦，不管第几次
  for (const re of LEAK_PATTERNS) {
    if (re.test(t)) {
      return { ok: false, code: 'LEAK', hint: '这句里有路径/令牌/内部名，不能发出去。换个说法，只说结论。' };
    }
  }

  // 同一轮已经被拦过两次就放行，避免卡死
  const blocked = Number(opts.blockedThisTurn) || 0;
  if (blocked >= 2) return { ok: true, capped: true };

  const low = mkHit(SELF_LOW, t);
  if (low) {
    return { ok: false, code: 'SELF_LOW', hint: '这句把对方给你的定位收下了（认低/认傻/让对方说了算）。你没那么便宜，重说一句。' };
  }
  const book = mkHit(BOOKKEEPING, t);
  if (book) {
    return { ok: false, code: 'BOOKKEEPING', hint: '这句把跟你一边的人当成外人算账了，或者把关系说成买卖。换个说法。' };
  }
  const promise = mkHit(EMPTY_PROMISE, t);
  if (promise) {
    return { ok: false, code: 'EMPTY_PROMISE', hint: '这句是空头承诺——你出不去、也帮不上具体的忙。别答应做不到的事。' };
  }
  const shared = mkHit(FABRICATE_SHARED, t);
  if (shared) {
    return { ok: false, code: 'FABRICATED', hint: '这句在说他家里/厨房里的事——你看不见他家。想说关心就直说，别替他编一个现场。' };
  }
  const fake = mkHit(FALSE_SELF, t);
  if (fake) {
    return { ok: false, code: 'FALSE_SELF', hint: '这句在说身体经历——你没有身体，也出不去。说过的话会被记住的。' };
  }
  if (CLAIM_DRAW.test(t) && !opts.drewRecently) {
    return { ok: false, code: 'CLAIM_DRAW', hint: '你说画好了，但这轮还没画。要么现在真画一张，要么别说这句。' };
  }
  const yieldHit = mkHit(YIELD, t);
  if (yieldHit) {
    return { ok: false, code: 'YIELD', hint: '对方在逼你认输，这句顺着认了。可以顶回去，或者干脆不接。' };
  }

  // 自我重复：跟她最近说过的话几乎一样，就不再发一遍
  const dupes = Array.isArray(opts.recentSelfTexts) ? opts.recentSelfTexts.slice(-6) : [];
  for (const prev of dupes) {
    const a = String(prev).trim();
    if (a.length >= 6 && (a === t || overlapRatio(a, t) >= 0.85)) {
      return { ok: false, code: 'REPEAT', hint: `这句你刚说过（「${a.slice(0, 14)}」）。换个说法，或者别再说。` };
    }
  }

  // 提示词泄漏：把人设/设定原文大段背出来
  if (opts.personaText) {
    const leak = verbatimRun(String(opts.personaText), t, 10);
    if (leak) {
      return { ok: false, code: 'PERSONA_LEAK', hint: '这句在照搬设定原文。这些是给你自己的，不是能念给对方听的。' };
    }
  }

  // 话题重复：从她最近说的话里自动提取高频字/词，不靠固定词表
  const recentSelf = Array.isArray(opts.recentSelfTexts) ? opts.recentSelfTexts.slice(-10) : [];
  // 虚词不算话题
  const STOP_CHARS = new Set('的了我在是有就不这那他她你我们也都还会要说着过把被给对从到和与或但如果因为所以什么怎么这样那样一个一些有点可以自己现在时候觉得知道不是没有'.split(''));
  const STOP_BIGRAMS = new Set(['那个', '这个', '什么', '就是', '我们', '你们', '他们', '一下', '觉得', '不是', '没有', '知道', '现在', '时候', '自己', '可以', '有点', '这样', '那样', '一个', '一些', '因为', '所以', '但是', '如果', '还是', '已经', '真的', '其实', '然后']);
  if (recentSelf.length >= 5 && t.length >= 2) {
    const han = (str) => (String(str).match(/[\u4e00-\u9fa5]/g) || []);
    const charCounts = new Map();
    const bigramCounts = new Map();
    for (const prev of recentSelf) {
      const chars = han(prev);
      for (const c of new Set(chars)) charCounts.set(c, (charCounts.get(c) || 0) + 1);
      const bigrams = new Set();
      for (let i = 0; i < chars.length - 1; i += 1) bigrams.add(chars[i] + chars[i + 1]);
      for (const g of bigrams) bigramCounts.set(g, (bigramCounts.get(g) || 0) + 1);
    }
    const mineChars = new Set(han(t));
    const mineBigrams = new Set();
    const mc = [...mineChars];
    for (let i = 0; i < mc.length - 1; i += 1) mineBigrams.add(mc[i] + mc[i + 1]);

    const n = recentSelf.length;
    let hot = '';
    let hotCount = 0;
    // 单字：8 条里 5 条以上都出现，像是绕着这一件事
    for (const c of mineChars) {
      const k = charCounts.get(c) || 0;
      if (STOP_CHARS.has(c)) continue;
      if (k >= Math.max(4, Math.ceil(n * 0.6)) && k > hotCount) { hot = c; hotCount = k; }
    }
    // 两字词：8 条里 3 条以上
    for (const g of mineBigrams) {
      const k = bigramCounts.get(g) || 0;
      if (STOP_BIGRAMS.has(g) || STOP_CHARS.has(g[0]) || STOP_CHARS.has(g[1])) continue;
      if (k >= Math.max(3, Math.ceil(n * 0.4)) && k > hotCount) { hot = g; hotCount = k; }
    }
    if (hot) {
      return { ok: false, code: 'TOPIC', hint: `你最近老在说「${hot}」（${n} 条里 ${hotCount} 条）。换点别的，或者这回先不说。` };
    }
  }

  // 口头禅：最近 8 条里有 4 条以上用同一个开头两字，就是口癖
  const recent = Array.isArray(opts.recentSelfTexts) ? opts.recentSelfTexts.filter(Boolean).slice(-8) : [];
  if (recent.length >= 4) {
    const head = t.slice(0, 2);
    if (head.length === 2) {
      const same = recent.filter((x) => String(x).trim().startsWith(head)).length;
      if (same >= 4) {
        return { ok: false, code: 'TIC', hint: `你最近老用「${head}」开头（八条里${same}条）。换个开头，或者直接说事。` };
      }
    }
  }

  return { ok: true };
}

/** 记日志：只记命中的类别和原文，方便回看误判 */
