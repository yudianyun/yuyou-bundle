#!/usr/bin/env node
/**
 * mcp-bili.js — 让鲸鱼娘「看完整」一个 B 站视频
 *
 * 她看不见画面也听不见声音，但可以把一个视频的
 * 标题、简介全文、标签、数据、分P、热门评论 全读一遍。
 * 这比只看网页摘要「完整」得多。
 */

const readline = require('readline');

function extractBvid(s) {
  const m = /(BV[0-9A-Za-z]{10})/.exec(String(s || ''));
  return m ? m[1] : null;
}

async function jget(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      Referer: 'https://www.bilibili.com/',
    },
    signal: AbortSignal.timeout(20000),
  });
  return res.json();
}

function fmtDuration(sec) {
  const s = Number(sec) || 0;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

async function videoInfo(input) {
  const bvid = extractBvid(input);
  if (!bvid) throw new Error('没认出 BV 号，请给视频链接或 BV 号');

  const v = await jget(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`);
  if (v.code !== 0) throw new Error(`接口返回 ${v.code}: ${v.message}`);
  const d = v.data;

  const lines = [];
  lines.push(`《${d.title}》`);
  lines.push(`UP：${d.owner?.name} ｜ 时长 ${fmtDuration(d.duration)} ｜ 分区 ${d.tname}`);
  lines.push(`播放 ${d.stat?.view} ｜ 弹幕 ${d.stat?.danmaku} ｜ 点赞 ${d.stat?.like} ｜ 收藏 ${d.stat?.favorite}`);
  if (d.pubdate) lines.push(`发布：${new Date(d.pubdate * 1000).toLocaleDateString('zh-CN')}`);
  if (Array.isArray(d.pages) && d.pages.length > 1) {
    lines.push(`分P ${d.pages.length} 个：` + d.pages.slice(0, 8).map((p) => `P${p.page} ${p.part}`).join(' / '));
  }
  const tags = (d.tags || []).map((t) => t.tag_name).filter(Boolean);
  if (tags.length) lines.push(`标签：${tags.slice(0, 12).join('、')}`);
  lines.push('');
  lines.push('【简介全文】');
  lines.push((d.desc || '（没有简介）').slice(0, 2000));

  // 热门评论
  try {
    const c = await jget(`https://api.bilibili.com/x/v2/reply?type=1&oid=${d.aid}&sort=2&ps=12&pn=1`);
    const replies = (c.data && c.data.replies) || [];
    if (replies.length) {
      lines.push('');
      lines.push('【热门评论】');
      for (const r of replies.slice(0, 10)) {
        const txt = String((r.content && r.content.message) || '').replace(/\s+/g, ' ').slice(0, 120);
        if (txt) lines.push(`· ${r.member?.uname || '匿名'}（赞${r.like}）：${txt}`);
      }
    }
  } catch {}

  return lines.join('\n');
}

const TOOLS = [
  {
    name: 'bili_video',
    description:
      '完整读取一个 B 站视频：标题、简介全文、标签、播放数据、分P、热门评论。\n' +
      '她看不见画面也听不见声音，但读完这些能知道这视频在讲什么、大家在吵什么。\n' +
      '参数给视频链接或 BV 号都行。',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'B 站视频链接，或 BV 号（如 BV1L7xm64EHP）' },
      },
      required: ['video'],
    },
  },
];

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'bili', version: '1.0.0' } });
    return;
  }
  if (method === 'tools/list') { reply(id, { tools: TOOLS }); return; }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      if (name === 'bili_video') {
        reply(id, { content: [{ type: 'text', text: await videoInfo(args.video) }] });
        return;
      }
      replyError(id, -32601, `unknown tool: ${name}`);
    } catch (e) {
      reply(id, { content: [{ type: 'text', text: `出错：${e.message}` }], isError: true });
    }
    return;
  }
  if (id !== undefined) replyError(id, -32601, `unknown method: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let msg; try { msg = JSON.parse(s); } catch { return; }
  if (msg.method && msg.id !== undefined) handle(msg).catch((e) => replyError(msg.id, -32603, e.message));
});
