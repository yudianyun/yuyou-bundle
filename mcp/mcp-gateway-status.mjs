#!/usr/bin/env node
/**
 * mcp-gateway-status.js — 替代 SurfCore 的 snowluma-host
 *
 * 只有一个工具：snowluma_status（网关在线吗、登录的哪个号）。
 * 直接问 SnowLuma 的 HTTP 接口，不经过 SurfCore。
 *
 * 手写 JSON-RPC over stdio，不依赖 MCP SDK。
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..');
let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
} catch {}

const HTTP = (cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const TOKEN = cfg.snowluma?.accessToken || '';

async function call(action, body = {}) {
  const res = await fetch(`${HTTP}/${action}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  return res.json();
}

async function status() {
  try {
    const d = await call('get_login_info');
    const user = d?.data;
    if (!user) return '网关在，但没登录上。';
    return `网关在线，登录账号 ${user.user_id}（${user.nickname || '无昵称'}）。`;
  } catch (e) {
    return `网关连不上：${e?.message ?? e}。请自己启动 SnowLuma。`;
  }
}

const TOOLS = [{
  name: 'snowluma_status',
  description: '检查 QQ 网关是否在线、登录的是哪个号。只读。',
  inputSchema: { type: 'object', properties: {} },
}];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', async (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'gateway-status', version: '1.0.0' },
      } });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const text = await status();
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
      return;
    }
    if (method === 'notifications/initialized') return;
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(e?.message ?? e) } });
  }
});
