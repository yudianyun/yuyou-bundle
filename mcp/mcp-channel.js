#!/usr/bin/env node
/**
 * mcp-channel.js — 她自己的通道：看看刚说了什么，说错了撤回
 *
 * 这是"她自己审查"那一半：
 *   判断由她自己的模型做（judge），改口/撤回由她自己决定（这两个工具）。
 *   桥接只在旁边看她改，不替她改。
 */

const readline = require('readline');
const API = 'http://127.0.0.1:3919';

async function call(path, opts = {}) {
  const res = await fetch(`${API}${path}`, { ...opts, signal: AbortSignal.timeout(15000) });
  return res.json();
}

const TOOLS = [
  {
    name: 'my_recent_messages',
    description: '看看自己刚发出去的话（最近 10 条，带时间）。想说错了、想改口、想撤回之前，先用它看一眼。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'recall_message',
    description: '撤回自己刚发的一条。id 用 my_recent_messages 里给的。说错了、说重了、露了不该说的，都可以自己撤回——不用别人替你决定。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '消息 id' } },
      required: ['id'],
    },
  },
];

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', async (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'channel', version: '1.0.0' } });
    return;
  }
  if (method === 'tools/list') { reply(id, { tools: TOOLS }); return; }
  if (method === 'tools/call') {
    const name = params?.name;
    try {
      if (name === 'my_recent_messages') {
        const d = await call('/sent');
        const rows = (d.sent || []).map((x) => `[${x.at}] ${x.text}  (id=${x.id})`);
        reply(id, { content: [{ type: 'text', text: rows.length ? rows.join('\n') : '刚还没说过话。' }] });
        return;
      }
      if (name === 'recall_message') {
        const mid = String(params?.arguments?.id || '');
        const d = await call('/recall', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: mid }),
        });
        reply(id, { content: [{ type: 'text', text: d.ok ? `撤回了：${d.recalled}` : `没撤成：${d.error}` }] });
        return;
      }
      reply(id, { content: [{ type: 'text', text: `没有这个工具：${name}` }], isError: true });
    } catch (e) {
      reply(id, { content: [{ type: 'text', text: `失败：${e.message}` }], isError: true });
    }
    return;
  }
  if (id !== undefined) reply(id, {});
});
