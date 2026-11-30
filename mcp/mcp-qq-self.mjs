#!/usr/bin/env node
/**
 * mcp-qq-self.js — 她自己的 QQ 工具
 *
 * 以前这个工具转发给 SurfCore 的 MCP；SurfCore 停掉后就废了。
 * 现在直接打我们自己的通道（yuyou 的本地 API 3919）：
 *   /send /history /sent /recall /state /image /sticker /voice
 *
 * 工具名保持 qq_do(action, params)，跟她提示词里的写法一致。
 */

import readline from 'node:readline';
const API = 'http://127.0.0.1:3919';

async function call(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  return res.json();
}

// 动作 → 我们的 API
const ACTIONS = {
  qq_send_message: async (p) => {
    const text = Array.isArray(p.messages) ? p.messages[0] : (p.text || p.message);
    return call('/send', { method: 'POST', body: { key: p.key, text, quote: p.replyToMessageId } });
  },
  qq_reply: async (p) => {
    const text = Array.isArray(p.messages) ? p.messages[0] : (p.text || p.message);
    return call('/send', { method: 'POST', body: { key: p.key, text, quote: p.messageId } });
  },
  qq_get_recent_messages: async (p) => call(`/history?key=${encodeURIComponent(p.key || '')}&count=${p.limit || 15}`),
  qq_get_context_snapshot: async (p) => call(`/state?key=${encodeURIComponent(p.key || '')}`),
  qq_send_image: async (p) => call('/image', { method: 'POST', body: { key: p.key, url: p.url || p.file } }),
  qq_send_sticker: async (p) => call('/sticker', { method: 'POST', body: { key: p.key, emojiId: p.stickerId || p.emojiId } }),
  qq_list_stickers: async () => call('/sticker', { method: 'POST', body: {} }),
  qq_send_voice: async (p) => call('/voice', { method: 'POST', body: { key: p.key, text: p.text } }),
  qq_social_state: async (p) => call(`/state?key=${encodeURIComponent(p.key || '')}`),
};

const TOOL = {
  name: 'qq_do',
  description:
    'QQ 操作入口：qq_do(action, params)。\n' +
    '· 发消息 qq_send_message（params: key, messages 或 text）\n' +
    '· 引用回 qq_reply（key, messageId, text）\n' +
    '· 看历史 qq_get_recent_messages（key, limit）\n' +
    '· 看状态 qq_get_context_snapshot（key）\n' +
    '· 发图 qq_send_image（key, url）\n' +
    '· 发表情 qq_send_sticker（key, emojiId）/ 看有哪些 qq_list_stickers\n' +
    '· 发语音 qq_send_voice（key, text）\n' +
    'key 形如 private:123 或 group:456。自己刚发过的话用 my_recent_messages 看、recall_message 撤。',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', description: '动作名，如 qq_send_message' },
      params: { type: 'object', description: '该动作的参数', additionalProperties: true },
    },
    required: ['action'],
  },
};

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
    reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'qq', version: '2.0.0' } });
    return;
  }
  if (method === 'tools/list') { reply(id, { tools: [TOOL] }); return; }
  if (method === 'tools/call') {
    const args = params?.arguments || {};
    const action = String(args.action || '').trim();
    const fn = ACTIONS[action];
    if (!fn) {
      reply(id, { content: [{ type: 'text', text: `没有这个动作：${action}。可用：${Object.keys(ACTIONS).join('、')}` }], isError: true });
      return;
    }
    try {
      const out = await fn(args.params || {});
      const text = out?.ok === false ? `失败：${out.error}` : JSON.stringify(out).slice(0, 1200);
      reply(id, { content: [{ type: 'text', text }], isError: out?.ok === false });
    } catch (e) {
      reply(id, { content: [{ type: 'text', text: `失败：${e.message}` }], isError: true });
    }
    return;
  }
  if (id !== undefined) reply(id, {});
});
