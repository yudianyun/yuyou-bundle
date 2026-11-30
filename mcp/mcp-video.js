#!/usr/bin/env node
/**
 * mcp-video.js — 让她真的"看"视频
 *
 * video_frames  下视频 → 抽几帧 → 当图片给她看
 * video_subs    抓字幕 → 转成纯文字给她读
 *
 * 依赖：yt-dlp（E:\python）、ffmpeg（E:\ffmpeg）
 */

const readline = require('readline');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PY = 'E:\\python\\python.exe';
const FFMPEG = 'E:\\ffmpeg\\ffmpeg-7.1-full_build\\ffmpeg-7.1-full_build\\bin\\ffmpeg.exe';
const FFPROBE = 'E:\\ffmpeg\\ffmpeg-7.1-full_build\\ffmpeg-7.1-full_build\\bin\\ffprobe.exe';
const TMP = path.join(os.tmpdir(), 'whale-video');

function ensureTmp() {
  if (!fs.existsSync(TMP)) fs.mkdirSync(TMP, { recursive: true });
}

function bvidOf(input) {
  const m = /(BV[0-9A-Za-z]{10})/.exec(String(input || ''));
  if (m) return m[1];
  const a = /(av\d+)/i.exec(String(input || ''));
  return a ? a[1] : null;
}

function urlOf(input) {
  const id = bvidOf(input);
  if (!id) throw new Error('没认出 BV 号');
  return `https://www.bilibili.com/video/${id}`;
}

function run(cmd, args, timeout = 180000) {
  return execFileSync(cmd, args, {
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 下载视频（尽量小：480p 以下，最多前 3 分钟） */
function download(id, maxSeconds = 180) {
  ensureTmp();
  const out = path.join(TMP, `${id}.%(ext)s`);
  const base = path.join(TMP, id);
  if (fs.existsSync(base + '.mp4')) return base + '.mp4';

  const args = [
    '-m', 'yt_dlp',
    '-f', 'bv*[height<=480]/b[height<=480]/bv*/b',
    '--no-playlist',
    '-o', out,
    '--no-warnings',
  ];
  if (maxSeconds > 0) args.push('--download-sections', `*0-${maxSeconds}`);
  args.push(urlOf(id));

  run(PY, args, 300000);
  for (const ext of ['mp4', 'flv', 'mkv', 'webm']) {
    const p = base + '.' + ext;
    if (fs.existsSync(p)) return p;
  }
  const files = fs.readdirSync(TMP).filter((f) => f.startsWith(id + '.'));
  if (files.length) return path.join(TMP, files[0]);
  throw new Error('下载失败：找不到视频文件');
}

function duration(file) {
  try {
    const buf = run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], 30000);
    const d = parseFloat(String(buf).trim());
    return Number.isFinite(d) && d > 0 ? d : 60;
  } catch {
    return 60;
  }
}

/** 等间隔抽 N 帧，缩到 640 宽 */
function frames(file, count) {
  const dur = duration(file);
  const out = [];
  for (let i = 1; i <= count; i++) {
    const ts = (dur * i) / (count + 1);
    const jpg = path.join(TMP, `${path.basename(file, path.extname(file))}-f${i}.jpg`);
    try {
      run(FFMPEG, ['-ss', ts.toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', '-y', jpg], 60000);
      if (fs.existsSync(jpg)) out.push({ ts, jpg });
    } catch {}
  }
  return { dur, out };
}

function grabSubs(id) {
  ensureTmp();
  const args = [
    '-m', 'yt_dlp',
    '--skip-download',
    '--write-subs', '--write-auto-subs',
    '--sub-format', 'vtt',
    '--sub-langs', 'zh-Hans,zh-CN,zh,zh-Hant,en',
    '-o', path.join(TMP, `${id}.%(ext)s`),
    '--no-warnings',
    urlOf(id),
  ];
  try { run(PY, args, 120000); } catch {}
  const cand = fs.readdirSync(TMP).filter((f) => f.startsWith(id + '.') && f.endsWith('.vtt'));
  if (!cand.length) return null;
  const raw = fs.readFileSync(path.join(TMP, cand[0]), 'utf8');
  return vttToText(raw);
}

function vttToText(vtt) {
  const lines = vtt.split(/\r?\n/);
  const out = [];
  let last = '';
  for (const line of lines) {
    if (!line || /^WEBVTT/.test(line) || /^\d+$/.test(line) || line.includes('-->')) continue;
    const t = line.replace(/<[^>]+>/g, '').trim();
    if (!t || t === last) continue;
    last = t;
    out.push(t);
  }
  return out.join('\n');
}

function safeName(s) {
  return String(s || '').replace(/[^0-9A-Za-z_-]/g, '');
}

async function videoFrames(input, count) {
  const id = safeName(bvidOf(input) || '');
  if (!id) throw new Error('没认出 BV 号');
  const n = Math.min(Math.max(Number(count) || 6, 2), 10);
  const file = download(id);
  const { dur, out } = frames(file, n);
  if (!out.length) throw new Error('抽帧失败');
  const content = [{ type: 'text', text: `《${id}》共 ${dur.toFixed(0)} 秒，抽了 ${out.length} 帧（第 ${(dur / (n + 1)).toFixed(0)} 秒开始，等间隔）。` }];
  for (const f of out) {
    content.push({
      type: 'image',
      data: fs.readFileSync(f.jpg).toString('base64'),
      mimeType: 'image/jpeg',
    });
  }
  return content;
}

async function videoSubs(input) {
  const id = safeName(bvidOf(input) || '');
  if (!id) throw new Error('没认出 BV 号');
  const text = grabSubs(id);
  if (!text) return [{ type: 'text', text: '这个视频没有字幕。' }];
  const cut = text.length > 6000 ? text.slice(0, 6000) + '\n……（后面还有很多）' : text;
  return [{ type: 'text', text: cut }];
}

const TOOLS = [
  {
    name: 'video_frames',
    description:
      '真的"看"一个 B 站视频：下载后等间隔抽几帧，把画面直接给你看。\n' +
      '用完你能说出画面里有什么、是什么风格，而不是只听标题。\n' +
      '只下前 3 分钟、480p，慢的话半分钟。',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'BV 号或视频链接' },
        count: { type: 'number', description: '抽几帧，默认 6，最多 10' },
      },
      required: ['video'],
    },
  },
  {
    name: 'video_subs',
    description:
      '抓一个 B 站视频的字幕，转成纯文字给你读。没字幕会直说。\n' +
      '有字幕的话，这比看评论更接近视频本身在讲什么。',
    inputSchema: {
      type: 'object',
      properties: { video: { type: 'string', description: 'BV 号或视频链接' } },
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
    reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'video', version: '1.0.0' } });
    return;
  }
  if (method === 'tools/list') { reply(id, { tools: TOOLS }); return; }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      if (name === 'video_frames') { reply(id, { content: await videoFrames(args.video, args.count) }); return; }
      if (name === 'video_subs') { reply(id, { content: await videoSubs(args.video) }); return; }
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
