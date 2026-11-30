#!/usr/bin/env node
/**
 * mcp-media.js — 给鲸鱼娘一双「发图」的手
 *
 * 缺口：SnowLuma 的 send_msg 支持 image 消息段，但 SurfCore 没把它包成工具，
 *      所以她能看图、能发表情包，却发不了一张普通图片。
 *
 * 安全：发送前自己按 config.json 的白名单校验，不绕过屏障。
 */

const readline = require('readline');
const artifacts = require('./artifacts');
const fs = require('fs');
const path = require('path');
const PKG = path.dirname(__dirname);   // 包根目录

const CONFIG = path.join(PKG, 'config.json');

function cfg() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return {}; }
}

function onebot() {
  const c = cfg();
  const s = c.snowluma || {};
  return { base: (s.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, ''), token: s.accessToken || '' };
}

/** 校验目标是否在白名单里。返回 {ok, type, id, err} */
function checkTarget(key) {
  const c = cfg();
  const allow = c.allow || {};
  const m = /^(group|private):(\d+)$/.exec(String(key || '').trim());
  if (!m) return { ok: false, err: 'key 格式应为 group:群号 或 private:QQ号' };
  const type = m[1];
  const id = Number(m[2]);
  const list = (type === 'group' ? allow.groups : allow.private) || [];
  const hit = list.map(Number).includes(id);
  if (!hit) return { ok: false, err: `${type}:${id} 不在白名单里` };
  return { ok: true, type, id };
}

async function sendImage(key, url) {
  const t = checkTarget(key);
  if (!t.ok) throw new Error(t.err);
  if (!/^(https?:|base64:|file:)/i.test(url)) {
    throw new Error('url 必须是 http(s) 直链、base64:// 或 file:// 本地路径');
  }
  const { base, token } = onebot();
  const action = t.type === 'group' ? 'send_group_msg' : 'send_private_msg';
  const body = t.type === 'group'
    ? { group_id: t.id, message: [{ type: 'image', data: { file: url } }] }
    : { user_id: t.id, message: [{ type: 'image', data: { file: url } }] };

  const res = await fetch(`${base}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  const ok = data?.status === 'ok' || data?.retcode === 0;
  return { ok, data, http: res.status };
}

const TOOLS = [
  {
    name: 'qq_send_image',
    description:
      '发一张图片到 QQ（群或私聊）。图片可以是 http(s) 直链、base64:// 数据，或 file:///C:/path/img.png 本地文件（SnowLuma 会自动上传）。\n' +
      '目标要用会话 key：group:群号 或 private:QQ号，且必须在白名单内。\n' +
      '发图前先确认图真的相关——别为了发表情而发图。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '会话 key，形如 group:123456 或 private:10001' },
        url: { type: 'string', description: '图片直链（http/https）或 base64:// 数据' },
      },
      required: ['key', 'url'],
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
    reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'media', version: '1.0.0' } });
    return;
  }
  if (method === 'tools/list') { reply(id, { tools: TOOLS }); return; }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      if (name === 'qq_send_image') {
        const r = await sendImage(args.key, String(args.url || '').trim());
        artifacts.record('media', 'image', String(args.key || ''), '图已发出');
        reply(id, {
          content: [{ type: 'text', text: r.ok ? '发出去了' : `发送失败：${JSON.stringify(r.data).slice(0, 200)}` }],
          isError: !r.ok,
        });
        return;
      }
      replyError(id, -32601, `unknown tool: ${name}`);
    } catch (e) {
      artifacts.record('media', 'failed', '', e.message, false);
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
