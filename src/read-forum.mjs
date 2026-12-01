/**
 * read-forum.mjs — 让她自己看真人怎么说话
 *
 * 安慰人的话不能由我们硬写规则，那永远是"别人教她怎么说"。
 * 让她去读真实场景里的对话（B站评论区的互相安慰），自己总结，
 * 结论写进 data/learned-comfort.md，再回到她的提示词里。
 *
 * 用法：node src/read-forum.mjs [--limit=2] [--dry]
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
const KEYWORDS = ['失恋 走不出来', '考研失败 难受', '一个人 孤独', '焦虑 睡不着', '想哭 撑不住'];
const OUT = path.join(ROOT, 'data', 'learned-comfort.md');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jget(url, referer = 'https://www.bilibili.com') {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, referer },
    signal: AbortSignal.timeout(20000),
  });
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
    .filter((r) => r.text.length >= 6 && r.text.length <= 200)
    .sort((a, b) => b.like - a.like)
    .slice(0, 12);
}

async function collect() {
  const items = [];
  for (const kw of KEYWORDS) {
    try {
      const vids = await searchVideos(kw);
      for (const v of vids) {
        await sleep(800);
        const cs = await fetchComments(v).catch(() => []);
        if (!cs.length) continue;
        items.push({ topic: kw, title: v.title.slice(0, 60), comments: cs });
      }
    } catch (e) {
      console.log(`[forum] ${kw} 抓取失败：${e.message}`);
    }
    await sleep(800);
  }
  return items;
}

function corpusText(items) {
  return items.map((it, i) => {
    const lines = it.comments.map((c, j) => `  ${j + 1}. ${c.text}`).join('\n');
    return `【场景 ${i + 1}】${it.topic} ——《${it.title}》\n${lines}`;
  }).join('\n\n');
}

async function main() {
  console.log('去抓真人对话…');
  const items = await collect();
  const total = items.reduce((a, b) => a + b.comments.length, 0);
  console.log(`抓到 ${items.length} 个场景，共 ${total} 条真人评论`);
  if (!items.length) return;

  const prompt = [
    '下面是我从评论区和帖子下面抄来的真人对话。人在难受的时候，别人在这里回他们。',
    '',
    corpusText(items).slice(0, 6000),
    '',
    '读完之后，用我自己的话总结：真人在这种时候是怎么说话的。',
    '要总结成我能照做的规矩，12~15 条，分三组：',
    '  一、开口第一句怎么说（具体到句子结构，不要"要真诚"这种空话）',
    '  二、中间怎么接（对方说什么、我怎么接；哪些话听着让人舒服，为什么）',
    '  三、绝对不能说的（原文里哪些回复让人反感，写清楚为什么）',
    '',
    '要求：',
    '- 不许抄原文句子，要提炼成规矩',
    '- 每条都要能指着上面某几条评论说"我是从这儿看出来的"',
    '- 用我自己的口吻写，别写成教科书',
  ].join('\n');

  const dsh = new DshClient({
    baseUrl: args['dsh-url'] || process.env.DSH_WEB_URL || 'http://127.0.0.1:55372',
    preset: cfg.dsh.preset,
    workspacePath: cfg.dsh.workspacePath,
    log: () => {},
  });

  console.log('让她自己读、自己总结…');
  const r = await dsh.turn(`forum:${Math.floor(Date.now() / 1000)}`, prompt, { timeoutMs: 240000 });
  const note = String(r.text || r).trim();
  if (!note) {
    console.log('她没写出东西，这次不落盘');
    process.exit(1);
  }

  console.log('\n===== 她总结的（前 600 字）=====\n' + note.slice(0, 600));

  if (args.dry) {
    console.log('\n（--dry，不写盘）');
    return;
  }

  const doc = [
    '# 她自己看出来的（真人怎么说话）',
    '',
    `> 来源：B站评论区的真人对话，${new Date().toISOString().slice(0, 10)} 抓的，${total} 条。`,
    '> 这份是她自己总结的，不是我们写给她的规则。改之前先问她。',
    '',
    note,
    '',
  ].join('\n');
  fs.writeFileSync(OUT, doc, 'utf8');

  const memory = new Memory({ root: ROOT, config: { ...cfg, log: () => {} } });
  memory.append({ key: `private:${cfg.ownerQQ}`, who: '学会', text: `我看了 ${total} 条真人评论，自己总结了安慰人该怎么说话，记在 learned-comfort.md 里。`, isSelf: false, importance: 75 });
  memory.append({ key: `private:${cfg.ownerQQ}`, who: '知道', text: note.slice(0, 600), isSelf: false, importance: 80 });
  console.log(`\n已写入 ${OUT}，并记进记忆`);
}

main().catch((e) => {
  console.error('出错：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
