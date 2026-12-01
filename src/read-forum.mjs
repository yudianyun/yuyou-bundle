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
    .slice(0, 2)
    .map((r) => ({ aid: r.aid, bvid: r.bvid, title: String(r.title || '').replace(/<[^>]+>/g, '') }));
}

async function fetchComments(v) {
  const u = `https://api.bilibili.com/x/v2/reply?type=1&oid=${v.aid}&pn=1&ps=20&sort=2`;
  const d = await jget(u, `https://www.bilibili.com/video/${v.bvid}`);
  const rows = (d?.data?.replies) || [];
  return rows
    .map((r) => ({ text: String(r.content?.message || '').trim(), like: Number(r.like) || 0 }))
    .filter((r) => r.text.length >= 6 && r.text.length <= 220)
    .sort((a, b) => b.like - a.like)
    .slice(0, 12);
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

function corpusText(batch, kind) {
  const use = kind ? batch.filter((b) => b.kind === kind) : batch;
  return use.map((it, i) => {
    const lines = it.comments.slice(0, 8).map((c, j) => `  ${j + 1}. ${c.text}`).join('\n');
    return `【场景 ${i + 1}·${it.topic}】《${it.video}》\n${lines}`;
  }).join('\n\n');
}

async function main() {
  const limit = Number(args.limit) || TOPICS.length;
  console.log('去抓真人对话…');
  const batch = await collect(limit);
  const total = batch.reduce((a, b) => a + b.comments.length, 0);
  console.log(`抓到 ${batch.length} 个场景，${total} 条真人评论`);

  const saved = saveRaw(batch);
  console.log('已存语料：' + JSON.stringify(saved));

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
    corpusText(batch).slice(0, 6000),
    '',
    '读完用我自己的话总结：真人是怎么说话的。12~15 条，要能直接照做，分三组：',
    '  一、开场怎么说',
    '  二、中间怎么接（对方说什么、我怎么接）',
    '  三、哪些说法听着假/招人烦',
    '',
    '要求：不抄原句；每条要能指着上面某个场景；用我自己的口吻，别写成教科书。',
  ].join('\n');

  console.log('让她读、让她自己总结…');
  const r1 = await dsh.turn(`forum:talk:${Math.floor(Date.now() / 1000)}`, talkPrompt, { timeoutMs: 240000 });
  const talk = String(r1.text || r1).trim();

  // 2) 安慰那一类单独总结
  let comfort = '';
  if (batch.some((b) => b.kind === 'comfort')) {
    const cPrompt = [
      '下面是人在难受时，别人在评论区回他的话。',
      '',
      corpusText(batch, 'comfort').slice(0, 4500),
      '',
      '读完用我自己的话总结：这种时候该怎么开口、怎么接、绝不能说什么。10~14 条。',
      '不抄原句；每条要能指着某个场景；用我自己的口吻。',
    ].join('\n');
    const r2 = await dsh.turn(`forum:comfort:${Math.floor(Date.now() / 1000) + 1}`, cPrompt, { timeoutMs: 240000 });
    comfort = String(r2.text || r2).trim();
  }

  if (!talk) {
    console.log('她没写出通用总结，这次不落盘');
    return;
  }

  console.log('\n===== 她总结的（前 500 字）=====\n' + talk.slice(0, 500));
  if (args.dry) {
    console.log('\n（--dry，不写盘）');
    return;
  }

  fs.writeFileSync(OUT_TALK, [
    '# 她自己看出来的（真人怎么说话）',
    '',
    `> 来源：B站评论区的真人对话，${today} 抓的，${total} 条。`,
    '> 这份是她自己总结的，不是我们写给她的规则。',
    '',
    talk, '',
  ].join('\n'), 'utf8');

  if (comfort) {
    fs.writeFileSync(OUT_COMFORT, [
      '# 她自己看出来的（对方难受时怎么说）',
      '',
      `> 来源：B站评论区，${today}，${batch.filter((b) => b.kind === 'comfort').length} 个场景。`,
      '> 她自己总结的，改之前先问她。',
      '',
      comfort, '',
    ].join('\n'), 'utf8');
  }

  const memory = new Memory({ root: ROOT, config: { ...cfg, log: () => {} } });
  memory.append({ key: `private:${cfg.ownerQQ}`, who: '学会', text: `我读了 ${total} 条真人评论，自己总结了真人怎么说话，记在 learned-talk.md。`, isSelf: false, importance: 75 });
  memory.append({ key: `private:${cfg.ownerQQ}`, who: '知道', text: talk.slice(0, 600), isSelf: false, importance: 80 });
  console.log('\n已写入 data/learned-talk.md' + (comfort ? ' 和 learned-comfort.md' : '') + '，并记进记忆');
}

main().catch((e) => {
  console.error('出错：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
