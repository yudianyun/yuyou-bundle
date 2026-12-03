/**
 * read-forum.mjs — 让她自己去读真人对话，读完入库
 *
 * 不只是安慰。真实网友之间的对话本身就是语料：
 * 怎么开场、怎么接话、什么时候收、什么话让人烦。
 *
 * 流程：
 *   1. 按话题在 B 站搜视频，抓评论区里的真人对话
 *   2. 原始语料存进 library/raw/forum/YYYY-MM-DD-<话题>.jsonl
 *   3. 让她读完自己总结（不是我们写规则），结论进 data/learned-talk.md
 *   4. 安慰那一类另存 data/learned-comfort.md
 *
 * 用法：node src/read-forum.mjs [--dsh-url=...] [--dry] [--limit=6]
 */

import fs from 'node:fs';
import path from 'node:path';
import { DshClient } from './dsh.js';
import { Memory } from './memory.js';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = a.match(/^--([^=]+)=?(.*)$/);
  return m ? [m[1], m[2] || true] : [a, true];
}));

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0';

// 两类话题：日常闲聊 + 难受的时候
const TOPICS = [
  { key: '安慰 失恋 走不出来', kind: 'comfort' },
  { key: '考研失败 难受', kind: 'comfort' },
  { key: '一个人 孤独 深夜', kind: 'comfort' },
  { key: '亲人去世 怎么走出来', kind: 'comfort' },
  { key: '职场 被裁员', kind: 'daily' },
  { key: '和父母吵架', kind: 'daily' },
  { key: '朋友 闹掰 和好', kind: 'daily' },
  { key: '租房 遇到的事', kind: 'daily' },
  { key: '养猫 日常', kind: 'daily' },
  { key: '减肥 坚持不下去', kind: 'daily' },
];

const RAW_DIR = path.join(ROOT, 'library', 'raw', 'forum');
const MANIFEST = path.join(ROOT, 'library', 'manifest.json');
const OUT_TALK = path.join(ROOT, 'data', 'learned-talk.md');
const OUT_COMFORT = path.join(ROOT, 'data', 'learned-comfort.md');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = new Date().toISOString().slice(0, 10);

async function jget(url, referer = 'https://www.bilibili.com') {
  const res = await fetch(url, { headers: { 'user-agent': UA, referer }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

async function searchVideos(kw) {
  const u = `https://api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&keyword=${encodeURIComponent(kw)}`;
  const d = await jget(u);
  const list = (d?.data?.result) || [];
  return list
    .filter((r) => Number(r.review) > 30)
    .slice(0, 4)
    .map((r) => ({ aid: r.aid, bvid: r.bvid, title: String(r.title || '').replace(/<[^>]+>/g, '') }));
}

async function fetchComments(v) {
  const out = [];
  for (let pn = 1; pn <= 2; pn += 1) {
    const u = `https://api.bilibili.com/x/v2/reply?type=1&oid=${v.aid}&pn=${pn}&ps=20&sort=2`;
    let d;
    try { d = await jget(u, `https://www.bilibili.com/video/${v.bvid}`); } catch { break; }
    const rows = (d?.data?.replies) || [];
    if (!rows.length) break;
    out.push(...rows.map((r) => ({ text: String(r.content?.message || '').trim(), like: Number(r.like) || 0 })));
    await sleep(600);
  }
  const seen = new Set();
  return out
    .filter((r) => r.text.length >= 6 && r.text.length <= 220)
    .filter((r) => (seen.has(r.text) ? false : (seen.add(r.text), true)))
    .sort((a, b) => b.like - a.like)
    .slice(0, 24);
}

async function collect(limit) {
  const topics = TOPICS.slice(0, limit);
  const batch = [];
  for (const t of topics) {
    try {
      const vids = await searchVideos(t.key);
      for (const v of vids) {
        await sleep(700);
        const cs = await fetchComments(v).catch(() => []);
        if (!cs.length) continue;
        batch.push({ topic: t.key, kind: t.kind, video: v.title.slice(0, 60), url: `https://www.bilibili.com/video/${v.bvid}`, comments: cs });
      }
    } catch (e) {
      console.log(`[forum] ${t.key} 抓取失败：${e.message}`);
    }
    await sleep(700);
  }
  return batch;
}

function saveRaw(batch) {
  try { fs.mkdirSync(RAW_DIR, { recursive: true }); } catch {}
  const byTopic = {};
  for (const b of batch) {
    const name = `${today}-${b.topic.replace(/[\\/\s]+/g, '_').slice(0, 24)}.jsonl`;
    const file = path.join(RAW_DIR, name);
    const lines = b.comments.map((c) => JSON.stringify({ at: new Date().toISOString(), source: 'bilibili', video: b.video, url: b.url, kind: b.kind, text: c.text, like: c.like }));
    try {
      fs.appendFileSync(file, lines.join('\n') + '\n', 'utf8');
      byTopic[name] = (byTopic[name] || 0) + lines.length;
    } catch (e) {
      console.log('[forum] 存语料失败：' + e.message);
    }
  }
  // 更新 manifest
  try {
    const m = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    m.forum ??= { files: 0, lines: 0, lastRun: '' };
    m.forum.files += Object.keys(byTopic).length;
    m.forum.lines += Object.values(byTopic).reduce((a, b) => a + b, 0);
    m.forum.lastRun = new Date().toISOString();
    m.forum.lastTopics = Object.keys(byTopic);
    fs.writeFileSync(MANIFEST, JSON.stringify(m, null, 1), 'utf8');
  } catch (e) {
    console.log('[forum] manifest 更新失败：' + e.message);
  }
  return byTopic;
}

/** 从语料里量出"说话方式"：长度、标点、语气词、书面语 */
function styleStats(batch) {
  const texts = batch.flatMap((b) => b.comments.map((c) => c.text));
  if (!texts.length) return '';
  const lens = texts.map((t) => t.length).sort((a, b) => a - b);
  const med = lens[Math.floor(lens.length / 2)];
  const avg = Math.round(lens.reduce((a, b) => a + b, 0) / lens.length);
  const long = texts.filter((t) => t.length > 60).length;
  const withPeriod = texts.filter((t) => /[。！？!?]$/.test(t)).length;
  const withEmoji = texts.filter((t) => /[\u{1F300}-\u{1FAFF}\[\]]/u.test(t)).length;
  const MOOD = ['啊', '吧', '呢', '嘛', '呀', '哈', '哦', '噢', '诶', '唉', '哎', '啦'];
  const mood = texts.filter((t) => MOOD.some((m) => t.includes(m))).length;
  const FORMAL = ['然而', '因此', '综上', '本质上', '换言之', '由此可见', '值得注意的是'];
  const formal = texts.filter((t) => FORMAL.some((m) => t.includes(m))).length;
  const pct = (n) => Math.round((n / texts.length) * 100);
  return [
    `条数 ${texts.length}；长度：最短 ${lens[0]} 字，中位 ${med} 字，平均 ${avg} 字`,
    `超过 60 字的长段：${pct(long)}%`,
    `结尾带句号/问号/叹号：${pct(withPeriod)}%（不带的占多数）`,
    `带表情或表情文字：${pct(withEmoji)}%`,
    `带语气词（啊吧呢嘛哈哦诶唉）：${pct(mood)}%`,
    `带书面语（然而/因此/综上/本质上）：${pct(formal)}%`,
  ].join('\n');
}

/** 把 library/raw/forum 里的语料全读出来（跨天累计） */
function loadLibrary() {
  const files = fs.existsSync(RAW_DIR) ? fs.readdirSync(RAW_DIR).filter((f) => f.endsWith('.jsonl')) : [];
  const batch = [];
  for (const f of files) {
    const topic = f.replace(/^tieba-\d{4}-\d{2}-\d{2}-/, '').replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.jsonl$/, '');
    // 一个文件里可能混着好几个帖子的楼层。必须按"帖子"分组，
    // 否则场景的 URL 取的是第一条帖，内容却可能来自另一条——链接和内容对不上。
    const groups = new Map();
    for (const line of fs.readFileSync(path.join(RAW_DIR, f), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      if (!d.text) continue;
      const key = String(d.tid || d.url || d.video || d.title || topic);
      if (!groups.has(key)) {
        groups.set(key, {
          topic,
          kind: d.kind || (d.source === 'tieba' ? 'daily' : 'daily'),
          video: d.video || d.title || '',
          url: d.url || (d.tid ? `https://tieba.baidu.com/p/${d.tid}` : ''),
          comments: [],
        });
      }
      groups.get(key).comments.push({ text: d.text, like: Number(d.like) || 0 });
    }
    for (const g of groups.values()) if (g.comments.length) batch.push(g);
  }
  return batch;
}

function corpusText(batch, kind, budget = 9000) {
  // 打乱顺序：不打乱的话，采样永远从文件开头取，贴吧的几千条根本轮不到
  const base = (kind ? batch.filter((b) => b.kind === kind) : batch).filter((b) => b.comments.length);
  const use = [...base];
  for (let i = use.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [use[i], use[j]] = [use[j], use[i]];
  }
  if (!use.length) return '';
  // 跨场景轮转采样：每个场景一轮取一条，直到字数用完
  // （直接截断会让前面几个吧把预算吃光）
  const idx = use.map(() => 0);
  const out = [];
  const seen = new Set();
  let used = 0;
  let round = 0;
  while (used < budget && round < 40) {
    let progressed = false;
    for (let i = 0; i < use.length && used < budget; i += 1) {
      const scene = use[i];
      while (idx[i] < scene.comments.length && seen.has(scene.comments[idx[i]].text)) idx[i] += 1;
      if (idx[i] >= scene.comments.length) continue;
      const c = scene.comments[idx[i]];
      idx[i] += 1;
      seen.add(c.text);
      const line = `${c.text}`;
      used += line.length + 1;
      if (!out[i]) out[i] = { head: `【场景 ${i + 1}·${scene.topic}】《${scene.video || scene.topic}》`, lines: [] };
      out[i].lines.push(`${out[i].lines.length + 1}. ${line}`);
      progressed = true;
    }
    if (!progressed) break;
    round += 1;
  }
  const text = out.filter(Boolean).map((b) => `${b.head}\n${b.lines.join('\n')}`).join('\n\n');
  return { text, order: use };
}

async function main() {
  const limit = Number(args.limit) || TOPICS.length;
  let batch;
  let total;
  if (args['from-lib']) {
    batch = loadLibrary();
    total = batch.reduce((a, b) => a + b.comments.length, 0);
    console.log(`从语料库读：${batch.length} 个场景，${total} 条`);
  } else {
    // 先抓贴吧（匿名可读，量比 B 站大一个数量级）
    try {
      const py = args.python || 'E:/python/python.exe';
      const script = path.join(ROOT, 'scripts', 'tieba-collect.py');
      if (fs.existsSync(script) && fs.existsSync(py.replace(/\//g, '\\'))) {
        console.log('[tieba] 先跑贴吧采集…');
        const { spawnSync } = await import('node:child_process');
        const r = spawnSync(py, [script, String(args.tieba || 10)], { cwd: ROOT, encoding: 'utf8', timeout: 10 * 60 * 1000 });
        const out = String(r.stdout || '').trim().split(/\r?\n/).pop();
        console.log('[tieba] ' + (out || (r.stderr || '').slice(-200)));
      } else {
        console.log('[tieba] 跳过（没装 python 或脚本）');
      }
    } catch (e) {
      console.log('[tieba] 失败：' + (e.message || e));
    }
    console.log('去抓真人对话…');
    batch = await collect(limit);
    total = batch.reduce((a, b) => a + b.comments.length, 0);
    console.log(`抓到 ${batch.length} 个场景，${total} 条真人评论`);
    const saved = saveRaw(batch);
    console.log('已存语料：' + JSON.stringify(saved));
  }

  if (!batch.length) return;

  const dsh = new DshClient({
    baseUrl: args['dsh-url'] || process.env.DSH_WEB_URL || 'http://127.0.0.1:55372',
    preset: cfg.dsh.preset,
    workspacePath: cfg.dsh.workspacePath,
    log: () => {},
  });

  // 1) 通用：真人怎么说话
  const talkPrompt = [
    '下面是我从评论区抄来的真人对话。他们互不相识，就是随口聊。',
    '',
    corpusText(batch, null, 9000).text,
    '',
    '读完用我自己的话总结：真人是怎么说话的。12~15 条，要能直接照做，分三组：',
    '  一、开场怎么说',
    '  二、中间怎么接（对方说什么、我怎么接）',
    '  三、哪些说法听着假/招人烦',
    '',
    '要求：不抄原句；每条要能指着上面某个场景；用我自己的口吻，别写成教科书。',
  ].join('\n');

  console.log('让她读、让她自己总结…');
  const topicsOnly = Boolean(args['topics-only']);
  if (topicsOnly) console.log('（只补话题，不重写总结）');
  const r1 = topicsOnly ? { text: '' } : await dsh.turn(`forum:talk:${Math.floor(Date.now() / 1000)}`, talkPrompt, { timeoutMs: 240000 });
  const talk = topicsOnly ? '' : String(r1.text || r1).trim();

  // 2) 说话方式：挑原句 + 长度节奏（不抽象成原则）
  const stats = styleStats(batch);
  const stylePrompt = [
    '下面是我抄来的真人评论。别总结道理，我要的是"说话方式"。',
    '',
    corpusText(batch, null, 7000).text,
    '',
    '从里面挑 10 句最像真人随口说出来的话，**原样抄下来，一个字都别改**。每句后面写一句：这句为什么像真人（是说到了具体的东西，还是短、还是没头没尾、还是语气）。',
    '',
    '再另外写 5 条我对"说话方式"的观察，比如句子多长、要不要标点、语气词用多少、什么时候干脆不接整句。',
    '这些观察要对着上面的句子说，不要空谈。',
    '',
    '你说的语料统计（供参考，不要照抄这串数字）：',
    stats,
  ].join('\n');
  const r3 = topicsOnly ? { text: '' } : await dsh.turn(`forum:style:${Math.floor(Date.now() / 1000) + 2}`, stylePrompt, { timeoutMs: 240000 });
  const style = String(r3.text || r3).trim();

  // 3) 安慰那一类单独总结
  let comfort = '';
  if (batch.some((b) => b.kind === 'comfort')) {
    const cPrompt = [
      '下面是人在难受时，别人在评论区回他的话。',
      '',
      corpusText(batch, 'comfort', 6000).text,
      '',
      '读完用我自己的话总结：这种时候该怎么开口、怎么接、绝不能说什么。10~14 条。',
      '不抄原句；每条要能指着某个场景；用我自己的口吻。',
    ].join('\n');
    const r2 = topicsOnly ? { text: '' } : await dsh.turn(`forum:comfort:${Math.floor(Date.now() / 1000) + 1}`, cPrompt, { timeoutMs: 240000 });
    comfort = String(r2.text || r2).trim();
  }

  if (!talk && !topicsOnly) {
    console.log('她没写出通用总结，这次不落盘');
    return;
  }

  if (talk) console.log('\n===== 她总结的（前 500 字）=====\n' + talk.slice(0, 500));
  if (args.dry) {
    console.log('\n（--dry，不写盘）');
    return;
  }

  if (!topicsOnly) fs.writeFileSync(OUT_TALK, [
    '# 她自己看出来的（真人怎么说话）',
    '',
    `> 来源：B站评论区的真人对话，${today} 抓的，${total} 条。`,
    '> 这份是她自己总结的，不是我们写给她的规则。',
    '',
    talk, '',
  ].join('\n'), 'utf8');

  if (style && !topicsOnly) {
    fs.writeFileSync(path.join(ROOT, 'data', 'learned-style.md'), [
      '# 她自己看出来的（说话方式）',
      '',
      `> 来源：B站评论区的真人对话，${today}，${total} 条。原句照抄，没改字。`,
      '',
      '## 语料统计（脚本量的，不是她写的）',
      '',
      stats,
      '',
      '## 她挑出来的原句和理由',
      '',
      style,
      '',
    ].join('\n'), 'utf8');
  }

  if (comfort && !topicsOnly) {
    fs.writeFileSync(OUT_COMFORT, [
      '# 她自己看出来的（对方难受时怎么说）',
      '',
      `> 来源：B站评论区，${today}，${batch.filter((b) => b.kind === 'comfort').length} 个场景。`,
      '> 她自己总结的，改之前先问她。',
      '',
      comfort, '',
    ].join('\n'), 'utf8');
  }

  // 4) 从这批场景里长出新话题：语料不只用来说话，也用来找由头
  let topics = [];
  let topicOrder = [];
  try {
    const tPrompt = [
      '下面是真人聊天的场景。别总结，从里面挑 10 件事，写成我以后想跟人聊的由头。',
      '',
      (() => { const t = corpusText(batch, null, 5000); topicOrder = t.order; return t.text; })(),
      '',
      '对每一件，写三行：',
      '  背景：交代清楚这是谁、什么处境、发生了什么、结果怎样（≤60 字，让没看过的人也听得懂）',
      '  想聊：一句话说清这件事里什么让我想聊（≤40 字，具体到人/动作/结果）',
      '  想问：可以拿去问别人的一句（≤30 字，具体，别空泛）',
      '',
      '每条前面标出来源，比如【贴吧·失恋】或【B站·视频标题】。',
      '只要 JSON 数组：[{"i":场景编号,"bg":"","want":"","ask":""}]。',
      '注意：i 必须抄上面【场景 N】里的那个 N，不是你列的条目序号。',
    ].join('\n');
    const rt = await dsh.turn(`forum:topics:${Math.floor(Date.now() / 1000) + 3}`, tPrompt, { timeoutMs: 240000 });
    const txt = String(rt.text || rt);
    const a = txt.indexOf('[');
    const b = txt.lastIndexOf(']');
    topics = a >= 0 && b > a ? JSON.parse(txt.slice(a, b + 1)) : [];
  } catch (e) {
    console.log('[forum] 话题生成失败：' + (e.message || e));
  }

  const memory = new Memory({ root: ROOT, config: { ...cfg, log: () => {} } });
  // 上一次的总结不该一直留着——她会跟着旧结论走，就变不成了
  if (!topicsOnly) try {
    const mf = path.join(ROOT, 'data', 'memory.jsonl');
    const keep = fs.readFileSync(mf, 'utf8').split(/\r?\n/).filter(Boolean).filter((line) => {
      try {
        const d = JSON.parse(line);
        const t = String(d.text || '');
        if (d.who === '学会' && t.includes('【总结】')) return false;
        if (d.who === '知道' && t.includes('【总结】')) return false;
        return true;
      } catch { return true; }
    });
    fs.writeFileSync(mf, keep.join('\n') + '\n', 'utf8');
    console.log('[forum] 旧总结已清掉，准备写新的');
  } catch (e) {
    console.log('[forum] 清旧总结失败：' + (e.message || e));
  }

  /** 这条话题在它标注的语料里站得住吗：背景里说的东西，原文里得找得到 */
  function grounded(sc, bg, want) {
    if (!sc || !sc.comments || !sc.comments.length) return false;
    // 标题也算原文的一部分：很多话题就是从标题长出来的，只比楼层会误判
    const src = [sc.video, sc.topic, ...sc.comments.map((c) => c.text)].join('');
    const probe = String(bg || '') + String(want || '');
    const grams = new Set();
    const chars = probe.replace(/[^\u4e00-\u9fa5]/g, '');
    for (let i = 0; i < chars.length - 1; i += 1) grams.add(chars.slice(i, i + 2));
    if (!grams.size) return false;
    let hit = 0;
    for (const g of grams) if (src.includes(g)) hit += 1;
    const ratio = hit / grams.size;
    // 背景通常是转述，字面重合不会高。0.3 是"确实指向这段语料"的下限
    return { ok: ratio >= 0.25, ratio: Number(ratio.toFixed(2)) };
  }

  const log2 = (m) => console.log(m);
  if (Array.isArray(topics) && topics.length) {
    const scenes = batch;
    let added = 0;
    for (const t of topics) {
      let sc = topicOrder[Number(t.i) - 1] || scenes[Number(t.i) - 1];
      if (!sc || !t.want) continue;
      let gv = grounded(sc, t.bg, t.want);
      // 编号对不上就按内容重新找：模型常把它自己列的序号当成场景编号
      if (!gv.ok) {
        let best = null;
        let bestRatio = 0;
        const pool = (topicOrder.length ? topicOrder : scenes).slice(0, 1200);
        for (const cand of pool) {
          const r = grounded(cand, t.bg, t.want);
          if (r.ratio > bestRatio) { bestRatio = r.ratio; best = cand; }
        }
        if (best && bestRatio >= 0.5) {
          sc = best;
          gv = { ok: true, ratio: bestRatio };
          log2(`[topic] 编号对不上，按内容找回来了（重合 ${bestRatio.toFixed(2)}）`);
        }
      }
      if (!gv.ok) {
        log2(`[topic] 丢掉（重合 ${gv.ratio}）bg=${String(t.bg || t.want).slice(0, 22)} | 取到的场景=${String(sc.video || sc.topic).slice(0, 22)} | 楼层 ${sc.comments.length}`);
        continue;
      }
      // 明确标成"别人身上看到的事"，她才知道不能认领成自己的经历
      const tag = sc.url && sc.url.includes('tieba')
        ? `【别人的事·贴吧·${sc.topic}】`
        : `【别人的事·B站·${String(sc.video || sc.topic).slice(0, 16)}】`;
      const bg = t.bg ? `${String(t.bg).replace(/^【[^】]*】/, '')}；` : '';
      // 链接直接写进记忆文本开头：跟内容绑在一起，不再依赖第二张映射表
      const link = sc.url ? `[${sc.url}]` : '';
      memory.append({ key: `private:${cfg.ownerQQ}`, who: '想聊', text: `${link}${tag}${bg}我想说：${t.want}`, isSelf: false, importance: 60 });
      // 记住这条话题的原文地址：她说起来时可以顺手贴
      if (sc.url) {
        try {
          const mapFile = path.join(ROOT, 'data', 'topic-sources.json');
          const m = fs.existsSync(mapFile) ? JSON.parse(fs.readFileSync(mapFile, 'utf8')) : {};
          m[t.want.slice(0, 24)] = sc.url;
          const keys = Object.keys(m);
          if (keys.length > 400) for (const k of keys.slice(0, keys.length - 400)) delete m[k];
          fs.writeFileSync(mapFile, JSON.stringify(m, null, 1), 'utf8');
        } catch {}
      }
      added += 1;
      if (t.ask) {
        memory.append({ key: `private:${cfg.ownerQQ}`, who: '想问', text: `${tag}想问：${t.ask}`, isSelf: false, importance: 55 });
        added += 1;
      }
    }
    console.log(`[forum] 新话题 ${added} 条已进记忆`);
  }

  memory.append({ key: `private:${cfg.ownerQQ}`, who: '学会', text: `【总结】我读了 ${total} 条真人评论，自己总结了真人怎么说话，记在 learned-talk.md。`, isSelf: false, importance: 75 });
  memory.append({ key: `private:${cfg.ownerQQ}`, who: '知道', text: '【总结】' + talk.slice(0, 600), isSelf: false, importance: 80 });
  console.log(topicsOnly ? '\n（只补话题，总结未改）' : '\n已写入 data/learned-talk.md' + (comfort ? ' 和 learned-comfort.md' : '') + '，并记进记忆');
}

main().catch((e) => {
  console.error('出错：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
