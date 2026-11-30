#!/usr/bin/env node
/**
 * mcp-search.js — 替代 SurfCore 的 web-search-safe
 *
 * 两个工具，名字跟原来一样，别的地方不用改：
 *   web_search(query)  搜网页，返回标题/链接/摘要
 *   web_fetch(url)     抓网页正文（纯文本，限 5 万字）
 *
 * 只用公开接口：DuckDuckGo HTML 版 + 直接 GET。
 * 手写 JSON-RPC over stdio，不依赖 MCP SDK。
 */

import readline from 'node:readline';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function strip(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// 这个网络下 DuckDuckGo 连不上，用 Bing（cn.bing 可用）
async function webSearch(query, limit = 5) {
  const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&count=${limit * 2}`;
  const res = await fetch(url, {
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(20000),
  });
  const html = await res.text();
  const out = [];
  // Bing 结果块：<li class="b_algo"> … <h2><a href="...">标题</a></h2> … <p>摘要</p>
  const blocks = html.split('class="b_algo"').slice(1);
  for (const block of blocks) {
    if (out.length >= limit) break;
    const link = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"/);
    const title = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/);
    const snip = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    if (!link) continue;
    out.push(`- ${strip(title?.[1] || '')}\n  ${link[1]}\n  ${strip(snip?.[1] || '').slice(0, 200)}`);
  }
  return out.length ? out.join('\n\n') : '没搜到。';
}

async function webFetch(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,text/plain' }, signal: AbortSignal.timeout(25000) });
  const type = res.headers.get('content-type') || '';
  const raw = await res.text();
  const text = type.includes('html') ? strip(raw) : raw.replace(/\s+\n/g, '\n').trim();
  return text.slice(0, 50000);
}

const TOOLS = [
  {
    name: 'web_search',
    description: '搜网页。传一个查询词，返回标题、链接和摘要。',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'web_fetch',
    description: '抓一个 http(s) 网页的正文，返回纯文本（最多 5 万字）。',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
];

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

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
        serverInfo: { name: 'search', version: '1.0.0' },
      } });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      let text = '';
      if (name === 'web_search') text = await webSearch(args.query || '');
      else if (name === 'web_fetch') text = await webFetch(args.url || '');
      else throw new Error(`unknown tool ${name}`);
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
      return;
    }
    if (method === 'notifications/initialized') return;
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `出错：${e?.message ?? e}` }], isError: true } });
  }
});
