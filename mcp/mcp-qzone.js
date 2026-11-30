#!/usr/bin/env node
/**
 * mcp-qzone.js — 给 SurfCore 桥接补一个「QQ 空间说说」MCP 工具
 *
 * 背景：SnowLuma 有 send_qzone_msg / get_qzone_msg_list，但 SurfCore 没把它接成工具，
 *      所以鲸鱼娘目前有手发消息、没手发说说。这个 MCP server 补上那双手。
 *
 * 只依赖 Node 内置模块，手写 JSON-RPC over stdio（MCP 标准传输）。
 * Token 每次调用实时从自己的 config.json 读取。
 */

const readline = require('readline');
const artifacts = require('./artifacts');
const fs = require('fs');
const path = require('path');
const PKG = path.dirname(__dirname);   // 包根目录

const CONFIG = path.join(PKG, 'config.json');

function onebot() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  const s = cfg.snowluma || {};
  return {
    base: (s.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: s.accessToken || '',
  };
}

async function callOneBot(action, params) {
  const { base, token } = onebot();
  const res = await fetch(`${base}/${action}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(params || {}),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { http: res.status, data };
}

const TOOLS = [
  {
    name: 'qzone_post',
    description:
      '发一条 QQ 空间说说（纯文本）。发之前想清楚：说说是公开的，撤不回来。' +
      '写短一点，像人随手发的，不要写成长文或者总结。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '说说正文，纯文本，建议 5~60 字' },
      },
      required: ['text'],
    },
  },
  {
    name: 'qzone_recent',
    description: '读自己最近发过的说说（只读）。发之前可以先看一眼，避免重复。',
    inputSchema: {
      type: 'object',
      properties: {
        count: { type: 'number', description: '取几条，默认 3' },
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
      serverInfo: { name: 'qzone', version: '1.0.0' },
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
      if (name === 'qzone_post') {
        const text = String(args.text || '').trim();
        if (!text) throw new Error('正文不能为空');
        const r = await callOneBot('send_qzone_msg', { content: text });
        const ok = r.data?.status === 'ok' || r.data?.retcode === 0;
        if (ok) artifacts.record('qzone', 'post', String(text).slice(0, 40));
        reply(id, {
          content: [{
            type: 'text',
            text: ok ? `已发说说：${text}` : `发送失败：${JSON.stringify(r.data).slice(0, 300)}`,
          }],
          isError: !ok,
        });
        return;
      }
      if (name === 'qzone_recent') {
        const n = Number(args.count) || 3;
        const r = await callOneBot('get_qzone_msg_list', { pos: 0, num: n });
        const list = r.data?.data?.msglist || [];
        const fmt = list.map((m, i) =>
          `${i + 1}. ${m.content || '(无正文)'} — ${new Date((m.time || 0) * 1000).toLocaleDateString('zh-CN')}`
        ).join('\n');
        reply(id, { content: [{ type: 'text', text: fmt || '还没有说说' }] });
        return;
      }
      replyError(id, -32601, `unknown tool: ${name}`);
    } catch (e) {
      artifacts.record('qzone', 'failed', '', e.message, false);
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
  // 通知类（无 id）直接忽略
});
