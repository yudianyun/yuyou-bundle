#!/usr/bin/env node
/**
 * mcp-diary.js — 鲸鱼娘的日记本
 *
 * 设计要点：
 * 1. 只用 Node 内置模块，手写 JSON-RPC over stdio（MCP 标准传输）
 * 2. 只读写一个目录：<包目录>/data/diary
 * 3. 读取默认只看最近 3 天（最多 7 天）——旧的日记不主动翻，省 token
 */

const readline = require('readline');
const fs = require('fs');
const path = require('path');

const { DIARY: DIR } = require('./paths');
const artifacts = require('./artifacts');
const MAX_READ_DAYS = 7;
const DEFAULT_READ_DAYS = 3;

function ensureDir() {
  if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
}

function todayFile() {
  const d = new Date();
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return path.join(DIR, `${ymd}.md`);
}

function writeEntry(text, mood) {
  ensureDir();
  const d = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const f = todayFile();
  const head = mood ? `- **${hm}** 〔${mood}〕 ${text}` : `- **${hm}** ${text}`;
  if (!fs.existsSync(f)) {
    const ymd = path.basename(f, '.md');
    fs.writeFileSync(f, `# ${ymd}\n\n`, 'utf8');
  }
  fs.appendFileSync(f, head + '\n', 'utf8');
  artifacts.record('diary', 'write', f, String(text).slice(0, 60));
  return f;
}

function listDays() {
  ensureDir();
  return fs.readdirSync(DIR)
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
    .sort()
    .reverse();
}

function readRecent(days) {
  ensureDir();
  const n = Math.min(Math.max(Number(days) || DEFAULT_READ_DAYS, 1), MAX_READ_DAYS);
  const files = listDays().slice(0, n).reverse();
  if (!files.length) return '还没有日记。';
  return files.map((f) => {
    const body = fs.readFileSync(path.join(DIR, f), 'utf8').trim();
    return body;
  }).join('\n\n');
}

const TOOLS = [
  {
    name: 'diary_write',
    description:
      '写一句日记。有些话不想当面说，可以写在这里。不用天天写，想到才写。' +
      '写作口吻是自己的，不用工整，一句话也行。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '日记内容，一两句就够' },
        mood: {
          type: 'string',
          description: '可选的当时心情，例如：平静/有点烦/开心/累/别扭',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'diary_recent',
    description:
      '看自己最近几天的日记（默认 3 天，最多 7 天）。更早的不看——翻旧账又费钱又没意义。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '看最近几天，默认 3，最多 7' },
      },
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
    reply(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'diary', version: '1.0.0' },
    });
    return;
  }
  if (method === 'tools/list') {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      if (name === 'diary_write') {
        const text = String(args.text || '').trim();
        if (!text) throw new Error('内容不能为空');
        const f = writeEntry(text, args.mood ? String(args.mood).trim() : '');
        reply(id, { content: [{ type: 'text', text: `记下了（${path.basename(f)}）` }] });
        return;
      }
      if (name === 'diary_recent') {
        reply(id, { content: [{ type: 'text', text: readRecent(args.days) }] });
        return;
      }
      replyError(id, -32601, `unknown tool: ${name}`);
    } catch (e) {
      artifacts.record('diary', 'failed', '', e.message, false);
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
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  if (msg.method && msg.id !== undefined) {
    handle(msg).catch((e) => replyError(msg.id, -32603, e.message));
  }
});
