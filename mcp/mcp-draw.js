#!/usr/bin/env node
/**
 * mcp-draw.js — 给她一支笔
 *
 * 免费渠道（pollinations），不需要 key。
 * 画完存到 <包目录>/data/drawings/，同时返回 base64 直链，
 * 可以直接交给 qq_send_image 发出去（那个工具接受 base64:// 数据）。
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const PKG = path.dirname(__dirname);   // 包根目录

const { DRAWINGS: OUT_DIR } = require('./paths');
const artifacts = require('./artifacts');
if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

const TOOL = {
  name: 'draw',
  description:
    '画一张图并发给你自己看。prompt 描述画面（中文可以，越具体越好：主体、动作、场景、风格、光线）。\n' +
    '返回 image_url（base64:// 开头），把它整个交给 qq_send_image 的 url 参数就能发到 QQ。\n' +
    '画之前先想清楚要画什么——画不出来比不画更难看。',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: '画面描述' },
      width: { type: 'number', description: '宽度，默认 512' },
      height: { type: 'number', description: '高度，默认 512' },
    },
    required: ['prompt'],
  },
};

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

async function draw({ prompt, width, height }) {
  const w = Math.min(1024, Math.max(256, Number(width) || 512));
  const h = Math.min(1024, Math.max(256, Number(height) || 512));
  const q = encodeURIComponent(String(prompt || '').slice(0, 600));
  const url = `https://image.pollinations.ai/prompt/${q}?width=${w}&height=${h}&nologo=true&safe=false`;
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`画图接口 ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 2000) throw new Error('返回的不是图片');
  const file = path.join(OUT_DIR, `d-${Date.now()}.jpg`);
  fs.writeFileSync(file, buf);
  // 记录调用，供桥接判断"她是不是真的画了"
  try {
    fs.appendFileSync(path.join(PKG, 'data', 'draw-calls.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), prompt: String(prompt).slice(0, 80), file }) + '\n', 'utf8');
  } catch {}
  artifacts.record('draw', 'saved', file, String(prompt).slice(0, 60));
  return {
    file,
    bytes: buf.length,
    image_url: 'base64://' + buf.toString('base64'),
    note: '把这个 image_url 整串传给 qq_send_image 的 url 参数即可发送。',
  };
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', async (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'draw', version: '1.0.0' } });
    return;
  }
  if (method === 'tools/list') {
    reply(id, { tools: [TOOL] });
    return;
  }
  if (method === 'tools/call') {
    try {
      if (params?.name !== 'draw') throw new Error(`unknown tool ${params?.name}`);
      const out = await draw(params.arguments || {});
      reply(id, { content: [{ type: 'text', text: JSON.stringify(out) }] });
    } catch (e) {
      artifacts.record('draw', 'failed', '', e.message, false);
      reply(id, { content: [{ type: 'text', text: `画不出来：${e.message}` }], isError: true });
    }
    return;
  }
  if (id !== undefined) reply(id, {});
});
