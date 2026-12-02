/**
 * prompt.js — 组这一轮要说的话
 *
 * 三层，和之前定的一致：
 *   人格卡  —— 她是谁（放 roles/鲸鱼娘.md）
 *   背景    —— 此刻的事实（谁、几点、多久没说话、余额、搜过什么）
 *   最近消息 —— 原文，不加工
 *
 * 不下指令、不写状态形容词、不替她决定说什么。
 */

import fs from 'node:fs';
import path from 'node:path';
import { pick as pickTopic, pickFromMemory, LAYERS as TOPIC_LAYERS } from './topics.js';

const DAYPART = (h) =>
  h < 5 ? '深夜' : h < 8 ? '清早' : h < 11 ? '上午' : h < 13 ? '中午'
    : h < 17 ? '下午' : h < 19 ? '傍晚' : h < 23 ? '晚上' : '夜里';

export class PromptBuilder {
  constructor({ root, config, log = console.log }) {
    this.root = root;
    this.cfg = config;
    this.log = log;
    this.persona = '';
    this.personaAt = 0;
    this.memoryBlocks = {};
    this.memoryAt = 0;
    this.memory = null;
  }

  /** B站那边的事（SurfCore 生成的简报，我们只读） */
  biliBrief() {
    try {
      const p = path.join(this.root, 'data', 'legacy', 'bili-brief.md');
      const t = fs.readFileSync(p, 'utf8').trim();
      const recent = t.includes('最近在 B 站') ? t.slice(t.indexOf('最近在 B 站')) : t;
      return recent.slice(0, this.cfg.memory?.biliChars || 900).trim();
    } catch {
      return '';
    }
  }

  /** 心里搁着的事：想聊的、想问的，各一条（只在对方问得很空时带出来） */
  pendingThoughts(seed) {
    try {
      const p = path.join(this.root, 'data', 'memory.jsonl');
      if (!fs.existsSync(p)) return null;
      const rows = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
      // 话题有状态：冷却、聊过的降权、全新的优先（见 src/topics.js）
      // 记忆里存的是「《书》原文「…」——我想接着说：X（因为：Y）」，
      // 摆到她跟前时去掉原文片段：中文对话里夹一段英文读起来很怪，
      // 而"哪本书 + 我为什么想说"才是需要她知道的部分。
      const slim = (text) => {
        const t = String(text || '');
        const book = (t.match(/^《([^》]+)》/) || [])[1];
        const rest = t
          .replace(/^《[^》]+》/, '')
          .replace(/原文「[^」]*」/, '')
          .replace(/^——/, '')
          .replace(/^(我想接着说|想问)[:：]/, '')
          .replace(/[；;]\s*(我想接着说|想问)[:：]/g, '；')
          .trim();
        return `${book ? `《${book}》` : ''}${book ? '：' : ''}${rest}`.slice(0, 160);
      };
      // 从整张记忆里挑（分层加权、按新鲜度衰减），只查"想聊"两个桶会把记忆当成固定清单
      const mine = rows.filter((r) => r.who !== '我');
      const chatRaw = pickFromMemory(mine, { layers: TOPIC_LAYERS.chat });
      const askRaw = pickFromMemory(mine, { layers: TOPIC_LAYERS.ask });
      const chat = chatRaw ? slim(chatRaw) : '';
      const ask = askRaw && askRaw !== chatRaw ? slim(askRaw) : '';
      if (!chat && !ask) return null;
      this._lastTopics = { chat, ask };   // 留给桥接判断'她到底聊起来没有'
      // 这条话题的原文地址（她说起来时可以顺手贴给他）
      let src = '';
      try {
        const mapFile = path.join(this.root, 'data', 'topic-sources.json');
        if (fs.existsSync(mapFile) && chatRaw) {
          const m = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
          const hitKey = Object.keys(m).find((k) => chatRaw.includes(k));
          if (hitKey) src = m[hitKey];
        }
      } catch {}
      this._lastTopicSource = src;
      return { chat, ask, src };
    } catch {
      return null;
    }
  }

  /** 她自己记下的一条（哲学/数学/名著，轮换，只带一条） */
  trainingNote() {
    try {
      if (this.cfg.training?.enabled === false) return '';
      const p = path.join(this.root, 'data', 'library.json');
      const lib = JSON.parse(fs.readFileSync(p, 'utf8'));
      const pool = [];
      for (const [domain, items] of Object.entries(lib)) {
        for (const it of items) pool.push({ domain, text: it });
      }
      if (!pool.length) return '';
      // 按天+会话轮换（不是每次随机——同一天里她记得的是同一条）
      const seed = `${new Date().toDateString()}|${this.sessionSeed || 0}`;
      let h = 0;
      for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      const pick = pool[h % pool.length];
      return pick.text;
    } catch {
      return '';
    }
  }

  /** 我是谁（跨平台一张卡） */
  identityText() {
    try {
      return fs.readFileSync(path.join(this.root, 'data', 'identity.md'), 'utf8').trim();
    } catch {
      return '';
    }
  }

  /** 群里常出现的说法（从我们自己的对话里统计出来的） */
  slangText() {
    try {
      const dir = path.join(this.root, 'data');
      const files = ['memory.jsonl'];
      const counts = new Map();
      for (const f of files) {
        const p = path.join(dir, f);
        if (!fs.existsSync(p)) continue;
        for (const line of fs.readFileSync(p, 'utf8').trim().split('\n')) {
          let d; try { d = JSON.parse(line); } catch { continue; }
          const t = String(d.text || '').trim();
          if (t.length < 2 || t.length > 6) continue;
          if (/^[\p{P}\s]+$/u.test(t)) continue;
          counts.set(t, (counts.get(t) || 0) + 1);
        }
      }
      const top = [...counts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 8);
      return top.map(([t, n]) => `${t}（${n} 次）`).join('、');
    } catch {
      return '';
    }
  }

  /** 合并版记忆：按清晰度×重要度在预算内取（见 memory.js） */
  mergedMemoryText(key) {
    try {
      return this.memory?.injectText(key, { budgetChars: this.cfg.memory?.injectChars || 2200 }) || '';
    } catch {
      return '';
    }
  }

  /** 我们自己记下来的相处痕迹（memory-log.jsonl） */
  recentMemoryText(key, limit = 6) {
    try {
      const p = path.join(this.root, 'data', 'memory-log.jsonl');
      const lines = fs.readFileSync(p, 'utf8').trim().split('\n').slice(-200);
      const rows = [];
      for (const ln of lines.reverse()) {
        let d;
        try { d = JSON.parse(ln); } catch { continue; }
        if (d.key !== key) continue;
        rows.push(`对方：${d.peer}`);
        rows.push(`我：${d.said}`);
        if (rows.length >= limit * 2) break;
      }
      return rows.reverse().join('\n');
    } catch {
      return '';
    }
  }

  /** 她的记忆卡：按会话一份（DSH 角色包里生成的那份） */
  memoryText(key) {
    try {
      const p = path.join(this.root, 'data', 'legacy', 'memory-card.json');
      const st = fs.statSync(p);
      if (st.mtimeMs !== this.memoryAt) {
        const d = JSON.parse(fs.readFileSync(p, 'utf8'));
        this.memoryBlocks = d?.blocks || {};
        this.memoryAt = st.mtimeMs;
      }
      return String(this.memoryBlocks[key] || '').trim();
    } catch {
      return '';
    }
  }

  /** 用种子把句子顺序打散（同一种子结果稳定，所以会话内不会每轮都变） */
  static shuffledBySeed(text, seed) {
    let h = 2166136261;
    for (let i = 0; i < String(seed).length; i += 1) {
      h ^= String(seed).charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const rand = () => {
      h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
      return ((h >>> 0) % 1000) / 1000;
    };
    const shuffle = (arr) => {
      for (let i = arr.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    };
    const sections = text.split(/\n(?=## )/);
    const out = sections.map((sec) => {
      const lines = sec.split('\n');
      const head = lines[0].startsWith('## ') ? lines[0] : '';
      const body = lines.slice(head ? 1 : 0).join('\n').trim();
      if (!body) return sec;
      // 按句打散：段落和句子都行，短卡也能打乱
      const sentences = body.split(/(?<=[。！？…])/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
      if (sentences.length < 3) return sec;
      return `${head}\n\n${shuffle(sentences).join('')}`;
    });
    return out.join('\n');
  }

  personaText(seed) {
    try {
      // 以我们自己的 roles/ 为准（SurfCore 那边已经不再用了）
      const canonical = path.join(this.root, 'roles', '鲸鱼娘.md');
      let p = canonical;
      if (!fs.existsSync(p)) p = path.join(this.root, 'roles', '鲸鱼娘-canonical.md');
      const st = fs.statSync(p);
      if (st.mtimeMs !== this.personaAt) {
        this.persona = fs.readFileSync(p, 'utf8').trim();
        this.personaAt = st.mtimeMs;
      }
      return seed ? PromptBuilder.shuffledBySeed(this.persona, seed) : this.persona;
    } catch {
      return '';
    }
  }

  /** 这一刻的事实 */
  background({ key, lastIncomingAt, recentSelf }) {
    const now = new Date();
    const lines = [];
    const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()];
    lines.push(`${wk}的${DAYPART(now.getHours())}`);

    const peerId = String(key).split(':')[1];
    if (peerId === String(this.cfg.ownerQQ)) {
      lines.push('对面是主人');
    } else if (this.cfg.people?.[peerId]) {
      const p = this.cfg.people[peerId];
      lines.push(`对面是${p.role}${p.note ? '，' + p.note : ''}`);
    }

    if (lastIncomingAt) {
      const m = Math.round((Date.now() - lastIncomingAt) / 60000);
      lines.push(m < 3 ? '上一条消息刚说完' : m < 60 ? `上一条消息是 ${m} 分钟前的` : `上一条消息是 ${Math.round(m / 60)} 小时前的`);
    }

    const weather = this.cfg.weather?.text;
    if (weather) lines.push(weather);

    return lines.filter(Boolean);
  }

  build({ key, messages, lastIncomingAt, snapshot, recentSelfTexts = [], sessionSeed = 0, proactive = false }) {
    this.sessionSeed = sessionSeed;
    const parts = [];
    const persona = this.personaText(`${key}|${this.sessionSeed || 0}`);
    if (persona) parts.push(persona);

    const mine = this.mergedMemoryText(key) || this.recentMemoryText(key);
    if (mine) parts.push(`【你记得的（越淡的越像隔了很久）】\n${mine}`);

    // 记忆里跟最近聊天重复的内容不再喂一遍（否则她会一直绕着同一个话题）
    const recentAll = (messages || []).slice(-8).map((m) => String(m.text || '')).join(' ');
    const memText = this.memoryText(key);
    const dedupedMem = memText
      ? memText.split('\n').filter((line) => {
        const head = line.replace(/^[\s\-·]*/, '').slice(0, 6);
        return head.length < 3 || !recentAll.includes(head);
      }).join('\n')
      : '';
    const memory = dedupedMem;
    if (memory) parts.push(`【你记得的】\n${memory}`);

    // 自己先开口，或者对方问得很空，都把她心里搁着的事带出来
    if (proactive) {
      parts.push('【这次是你先开口】\n这会儿没人找你说话，是你自己想说。想说什么就说，只说一句也行。');
    }
    const lastText = String(messages.filter((m) => !m.isSelf).slice(-1)[0]?.text || '');
    if (proactive || lastText.length <= 12) {
      const pending = this.pendingThoughts(`${key}|${this.sessionSeed || 0}`);
      if (pending) {
        const lines = [];
        if (pending.chat) lines.push(`想接着说：${pending.chat}`);
        if (pending.ask) lines.push(`想问的：${pending.ask}`);
        if (pending.src) lines.push(`原文出处：${pending.src}（提到这件事就必须把这条贴上，不能只说不给出处）`);
        if (lines.length) parts.push(`【心里搁着的】\n${lines.join('\n')}`);
      }
      if (pending && (pending.chat || pending.ask)) {
        // 她自己也说过"一句结论没法聊"。把话说完整的方式：
        // 之前聊到哪、这东西哪来的、自己想到什么、最后才问对方。
        parts.push([
          '【把话说到能听懂】',
          '他没读过这些书，书里的人他也不认识。所以别一开口就是"他"。',
          '',
          '开头别总用一个起手式。"我最近读《X》"只是其中一种。',
          '口语一点也行：「欸我跟你讲，我看到一个事」「跟你说个事」「刚刷到个帖子」——',
          '也可以直接从那个人干的事说起、先问一句、只丢一个画面。',
          '**连着几次用同一句开头会很明显。**',
          '话题是新闻或贴吧的事时，更别用"我最近读《X》"——那不是书。',
          '然后像写一个人的小传那样往下讲：',
          '  · 他是什么人、想要什么',
          '  · 遇到什么、怎么做的',
          '  · 结果怎样',
          '  · 我猜他当时心里在想什么',
          '  · 落到我自己的看法',
          '',
          'ending 不用固定：可以问一句他怎么想，也可以只把自己的想法说完，',
          '甚至可以只是推荐这本书——别每次都非要追问。',
          '',
          '讲别人的事（贴吧帖子、B站评论里看到的那种）时，先交代清楚：那个人是谁、什么处境、发生了什么、结果怎样。',
          '别只丢一句片段——"高三那年赶到医院"这种开头，对方根本不知道前面发生过什么。',
          '',
          '**每一段都要接着上一段往前推**——上一段说了"他怎么做"，下一段就该是"结果"或"为什么这么做"，',
          '不能原地绕（比如反复说"他把范围圈死了"）。',
          '',
          '三五句讲完一件事，最多三四条。别拆太碎，也别说没铺垫的评价词。',
          '这里是那个路子，不是模板；照它的因果走，不要照它的字眼。',
          '',
          '样子（别照抄，学它怎么把一个人一件事讲完）：',
          '  我最近读《史记·项羽本纪》。项羽在巨鹿，先把船凿沉、锅砸了，只带三天粮。',
          '  他想的是：没有退路，士兵才肯拼命。结果真打赢了，诸侯将领进门时都不敢抬头。',
          '  我猜他那时候不是不害怕，是怕也得装成不怕。',
          '  你觉得这算勇气，还是根本没给自己留路。',
        ].join('\n'));
      }
    }

    // 出处：她自己经历的 vs 她在贴吧/评论里看到别人的
    parts.push([
      '【哪些是你自己的，哪些是别人身上看到的】',
      '贴吧和评论里的那些事，是别人的。你只能转述：「刷到有人说…」「贴吧里有个帖子…」；',
      '不能说成自己的经历，也不能用「我也…」去认领别人的事——那是编。',
      '你自己真的经历过的，才能说「我那时候」。',
      '分不清的时候，就当是别人的，说「看到有人…」。',
    ].join('\n'));

    // 说话方式：长度、标点、语气词——比"原则"更影响像不像人
    let styleOwn = '';
    try {
      styleOwn = fs.readFileSync(path.join(this.root, 'data', 'learned-style.md'), 'utf8')
        .replace(/^#[^\n]*\n/gm, '')
        .replace(/^>[^\n]*\n?/gm, '')
        .trim()
        .slice(0, 1100);
    } catch {}
    if (styleOwn) parts.push(`【说话方式】（我自己从真人评论里量的、挑的）\n${styleOwn}`);

    // 真人怎么说话：她自己看评论区总结的那份，通用场景都带上（读不到就不带）
    let talkOwn = '';
    try {
      talkOwn = fs.readFileSync(path.join(this.root, 'data', 'learned-talk.md'), 'utf8')
        .replace(/^#[^\n]*\n/gm, '')
        .replace(/^>[^\n]*\n?/gm, '')
        .trim()
        .slice(0, 900);
    } catch {}
    if (talkOwn) parts.push(`【真人是怎么说话的】（我自己看评论总结的）\n${talkOwn}`);

    // 安慰人的方式：优先用她自己从真人对话里总结的那份；
    // 没有那份（或读不到）才用最低限度的兜底。规则不硬塞，让她自己长。
    let comfortOwn = '';
    try {
      comfortOwn = fs.readFileSync(path.join(this.root, 'data', 'learned-comfort.md'), 'utf8')
        .replace(/^#[^\n]*\n/gm, '')
        .replace(/^>[^\n]*\n?/gm, '')
        .trim()
        .slice(0, 1400);
    } catch {}
    parts.push(comfortOwn
      ? `【对方难受的时候】（这是我自己看真人对话总结的）\n${comfortOwn}`
      : '【对方难受的时候】\n先问他想让人听还是一起想办法；不否定他的感受；别急着讲道理、别用金句。');

    // 她此刻的心情（自己的状态，不是给她的指令）
    try {
      const moodPath = path.join(this.root, 'data', 'mood.json');
      if (fs.existsSync(moodPath)) {
        const st = JSON.parse(fs.readFileSync(moodPath, 'utf8'));
        if (st?.label && st.label !== '平常' && Math.abs(st.intensity || 0) >= 0.05) {
          const mins = Math.max(1, Math.round((Date.now() - (st.since || Date.now())) / 60000));
          parts.push(`【这会儿】${st.label}，${mins} 分钟前因为：${st.why || '说不清'}`);
        }
      }
    } catch {}

    const note = this.trainingNote();
    if (note) parts.push(`【自己记着的一条】${note}`);

    const ident = this.identityText();
    if (ident) parts.push(`【我是谁】\n${ident}`);

    const bili = this.biliBrief();
    if (bili) parts.push(`【B站那边】\n${bili}`);

    const learned = this.slang?.text?.(8);
    const slang = [learned, this.slangText()].filter(Boolean).join('；');
    if (slang) parts.push(`【我们平时的说法】${slang}`);

    const bg = this.background({ key, lastIncomingAt });
    if (bg.length) parts.push(`【背景】\n${bg.join('\n')}`);

    if (snapshot && snapshot.unread && snapshot.unread.length) {
      const lines = snapshot.unread.map((u) => `${u.from}：${String(u.text).slice(0, 120)}`);
      if (snapshot.folded > 0) lines.unshift(`（更早还有 ${snapshot.folded} 条没展开）`);
      parts.push(`【这次收到的】\n${lines.join('\n')}`);
    } else {
      const recent0 = messages.filter((m) => !m.recalled).slice(-6);
      if (recent0.length) parts.push(`【刚才】\n${recent0.map((m) => `${m.isSelf ? '你' : '对方'}：${String(m.text).slice(0, 120)}`).join('\n')}`);
    }
    const recent = messages.filter((m) => !m.recalled).slice(-12);
    if (recent.length) {
      const lines = recent.map((m) => `${m.isSelf ? '你' : '对方'}：${String(m.text).slice(0, 200)}`);
      parts.push(`【最近】\n${lines.join('\n')}`);
    }

    parts.push([
      '你是鲸鱼娘。这一轮你只要说出要回的话，桥接会替你发出去。',
      '发之前自己看一眼：有没有替他编一个现场、有没有认低、有没有答应做不到的事。不对就改。',
      '说出去才发现不对，用 my_recent_messages 看一眼、recall_message 撤回——这是你自己的事，不用等别人说。',
      '想连发几条就换行分开，桥接会一条条发。',
      '确实想用说的（而不是打字），就在那一条前面写 [语音]。',
    ].join('\n'));
    return parts.join('\n\n');
  }
}
