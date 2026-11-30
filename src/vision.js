/**
 * vision.js — 让她看见图片
 *
 * DSH 的 session/prompt 不收图片块（实测 gateway/input-invalid），
 * 所以图片不进 DSH，而是在桥接这里先看一眼、变成一句话再交给她。
 *
 * 用的就是她自己的模型：deepseek-flash 支持图片输入。
 * key 从 DPAPI 加密文件解出来，只放内存。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { deepseekKeySource } from './paths.js';

let cachedKey = '';

/** 从环境变量 / config.json / DPAPI 文件取 API key（顺序见 paths.js） */
export function deepseekKey() {
  if (cachedKey) return cachedKey;
  const src = deepseekKeySource();
  if (src.apiKey) {
    cachedKey = src.apiKey;
    return cachedKey;
  }
  try {
    const file = String(src.keyFile || '').replace(/'/g, "''");
    if (!file || !fs.existsSync(file)) return '';
    const ps = [
      `$enc = Get-Content -LiteralPath '${file}' -Raw;`,
      '$sec = ConvertTo-SecureString $enc -ErrorAction Stop;',
      '$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec);',
      '[Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)',
    ].join(' ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 15000 });
    cachedKey = String(out).trim();
    return cachedKey;
  } catch {
    return '';
  }
}

/**
 * 看一眼图片，返回一句话描述。
 * @param {Buffer} buf 图片字节
 * @param {string} mime image/jpeg 等
 */
export async function describeImage(buf, mime = 'image/jpeg', { timeoutMs = 60000 } = {}) {
  const key = deepseekKey();
  if (!key) return '';
  const url = `data:${mime};base64,${buf.toString('base64')}`;
  const body = {
    model: 'deepseek-flash',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '用一两句话说出这张图里有什么、能看出什么情绪或意思。不要客套，不要解释你在做什么。' },
          { type: 'image_url', image_url: { url } },
        ],
      },
    ],
  };
  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return '';
  const d = await res.json();
  return String(d?.choices?.[0]?.message?.content || '').trim();
}

/** 从消息段里找图片，返回 [{file,url}] */
export function imageSegments(message) {
  if (!Array.isArray(message)) return [];
  return message
    .filter((s) => s?.type === 'image')
    .map((s) => ({ file: String(s.data?.file ?? ''), url: String(s.data?.url ?? '') }));
}
