/**
 * news.js — 自己抓新闻、自己写进记忆
 *
 * 新闻有时效：今天的能聊，三天后就没人接得上了。
 * 不能等人来喂，桥接自己每隔几小时去抓一次，挑没见过的写进记忆。
 *
 * 抓的是 RSS（中新网、IT之家），只取标题和摘要，不编细节；
 * 让模型用自己的话写 scene / want / why / ask，格式和读书话题一致。
 */

import fs from 'node:fs';
import path from 'node:path';

// 偏生活：社会新闻 + 生活/消费向的垂直站，少一点政务和硬件参数
const FEEDS = [
  { name: '新浪社会', url: 'http://rss.sina.com.cn/news/society/focus15.xml' },
  { name: '中新网社会', url: 'https://www.chinanews.com.cn/rss/society.xml' },
  { name: '少数派', url: 'https://sspai.com/feed' },
  { name: 'IT之家', url: 'https://www.ithome.com/rss/' },
];

const SKIP = /明星|恋情|绯闻|离婚|婚礼|热搜第一|八卦|彩票|足彩|比分|赛果/;

function stripHtml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseItems(xml, feedName) {
  const out = [];
  const blocks = String(xml).split(/<item[\s>]/).slice(1);
  for (const b of blocks) {
    const pick = (tag) => {
      const m = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      return m ? stripHtml(m[1]) : '';
    };
    const title = pick('title');
    const desc = pick('description') || pick('summary');
    const link = pick('link');
    const date = pick('pubDate') || pick('updated');
    const ts = Date.parse(date) || 0;
    if (!title || title.length < 8) continue;
    if (SKIP.test(title)) continue;
    out.push({ feed: feedName, title, desc: desc.slice(0, 220), link, ts });
  }
  return out;
}

async function fetchFeed(feed) {
  try {
    const res = await fetch(feed.url, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!res.ok) return [];
    const text = await res.text();
    return parseItems(text, feed.name);
  } catch {
    return [];
  }
}

/**
 * 抓一轮新闻并写进记忆。
 * @param {{dsh:object, memory:object, root:string, log?:Function, limit?:number}} opts
 */
export async function refreshNews({ dsh, memory, root, key = '', log = () => {}, limit = 6 }) {
  const seenPath = path.join(root, 'data', 'news-seen.json');
  let seen = {};
  try { seen = JSON.parse(fs.readFileSync(seenPath, 'utf8')); } catch {}
  if (!seen || typeof seen !== 'object') seen = {};

  const lists = await Promise.all(FEEDS.map(fetchFeed));
  const all = lists.flat().filter((it) => it.ts > Date.now() - 30 * 3600 * 1000);
  if (!all.length) {
    log('[news] 没有抓到新条目（可能没网或 RSS 变了）');
    return { imported: 0, fetched: 0 };
  }

  const fresh = all.filter((it) => !seen[it.title]);
  if (!fresh.length) {
    log('[news] 抓到的都是见过的');
    return { imported: 0, fetched: all.length };
  }

  // 按源轮转取：IT之家发得最勤，按时间排序会把其他源全挤掉
  const byFeed = {};
  for (const it of fresh.sort((a, b) => b.ts - a.ts)) (byFeed[it.feed] ||= []).push(it);
  const feeds = Object.keys(byFeed);
  const picked = [];
  let round = 0;
  while (picked.length < limit && round < 20) {
    let progressed = false;
    for (const f of feeds) {
      if (picked.length >= limit) break;
      const it = byFeed[f][round];
      if (!it) continue;
      picked.push(it);
      progressed = true;
    }
    if (!progressed) break;
    round += 1;
  }
  picked.sort((a, b) => b.ts - a.ts);
  log(`[news] 抓到 ${all.length} 条，新的 ${fresh.length} 条，取 ${picked.length} 条去写`);

  const prompt = [
    '下面是我今天看到的两三条新闻。对每一条，用我自己的话写四样：',
    '',
    picked.map((it, i) => `${i + 1}. 【${it.feed}】${it.title}\n   摘要：${it.desc || '(没有摘要)'}`).join('\n\n'),
    '',
    '四样：',
    '1. scene：这件事到底发生了什么（≤70 字，具体到人、动作、结果，只用上面给的信息，别编）',
    '2. want：我想跟人说的那一句（≤40 字，从具体细节出发）',
    '3. why：我为什么想说（≤40 字，写成"从……看出……"，不许孤立的评价词）',
    '4. ask：可以问对方的一句（≤30 字；没什么好问就留空）',
    '',
    '只要 JSON 数组：[{"i":序号,"scene":"","want":"","why":"","ask":""}]',
  ].join('\n');

  let got = null;
  try {
    const r = await dsh.turn(`news:${Math.floor(Date.now() / 1000)}`, prompt, { timeoutMs: 150000 });
    const text = String(r.text || r);
    const a = text.indexOf('[');
    const b = text.lastIndexOf(']');
    got = a >= 0 && b > a ? JSON.parse(text.slice(a, b + 1)) : null;
  } catch (e) {
    log('[news] 生成失败：' + (e.message || e));
    return { imported: 0, fetched: all.length };
  }
  if (!Array.isArray(got)) {
    log('[news] 模型返回不是 JSON，这轮不写');
    return { imported: 0, fetched: all.length };
  }

  let imported = 0;
  // 一周前的新闻别再留着：过期的"热点"拿去聊天只会露怯
  try {
    const mf = path.join(root, 'data', 'memory.jsonl');
    const lines = fs.readFileSync(mf, 'utf8').split(/\r?\n/).filter(Boolean);
    const nowMs = Date.now();
    const keep = lines.filter((line) => {
      try {
        const d = JSON.parse(line);
        if (!/新闻[】·]/.test(String(d.text || ''))) return true;
        return nowMs - Date.parse(d.at || 0) < 7 * 86400000;
      } catch { return true; }
    });
    if (keep.length !== lines.length) {
      fs.writeFileSync(mf, keep.join('\n') + '\n', 'utf8');
      log(`[news] 清掉 ${lines.length - keep.length} 条过期新闻`);
    }
  } catch {}

  const today = new Date().toISOString().slice(0, 10);
  for (const g of got) {
    const it = picked[Number(g.i) - 1];
    if (!it || !g.want) continue;
    const tag = `【${today} 新闻·${it.feed}】`;
    memory.append({ key: key, who: '想聊', text: `${tag}《${it.title}》：${g.scene}；我想说：${g.want}（因为：${g.why || ''}）`.slice(0, 260), isSelf: false, importance: 55 });
    imported += 1;
    if (g.ask) {
      memory.append({ key: key, who: '想问', text: `${tag}《${it.title}》：想问：${g.ask}`.slice(0, 200), isSelf: false, importance: 50 });
      imported += 1;
    }
    seen[it.title] = Date.now();
  }

  // 只留最近 500 条已见标题，避免文件无限长
  const keys = Object.keys(seen);
  if (keys.length > 500) {
    const keep = keys.sort((a, b) => seen[b] - seen[a]).slice(0, 500);
    const next = {};
    for (const k of keep) next[k] = seen[k];
    seen = next;
  }
  try { fs.writeFileSync(seenPath, JSON.stringify(seen, null, 1), 'utf8'); } catch {}

  log(`[news] 写进记忆 ${imported} 条`);
  return { imported, fetched: all.length };
}

