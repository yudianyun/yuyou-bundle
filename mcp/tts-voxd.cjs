#!/usr/bin/env node
/**
 * tts-voxd.js — 给 SurfCore 用的本地 TTS 服务（冒充 voxd）
 *
 * SurfCore 的语音功能要 POST http://127.0.0.1:8765/v1/speak/file，返回 wav 字节。
 * 这个脚本实现那个接口，背后接两种引擎：
 *
 *   1. DeepSeek 官方 TTS（voice_id=stella「海星」，官方女声）—— 需要 DEEPSEEK_API_KEY
 *   2. edge-tts（微软晓晓 zh-CN-XiaoxiaoNeural）—— 免费，不需要 key
 *
 * 优先官方；没有 key 就自动落到 edge-tts。想强制用哪个：环境变量 TTS_ENGINE=deepseek|edge
 */

const http = require('http');
const { execFile } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.TTS_PORT) || 8765;
const HOST = '127.0.0.1';
const PY = process.env.PYTHON || 'E:\\python\\python.exe';
const FFMPEG = process.env.FFMPEG || 'E:\\ffmpeg\\ffmpeg-7.1-full_build\\ffmpeg-7.1-full_build\\bin\\ffmpeg.exe';
const CACHE_DIR = path.join(process.env.TEMP || os.tmpdir(), 'whale-tts');
const DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY || '';
const EDGE_VOICE = process.env.EDGE_VOICE || 'zh-CN-XiaoxiaoNeural';
const ENGINE = process.env.TTS_ENGINE || (DEEPSEEK_KEY ? 'deepseek' : 'edge');

if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 120000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).slice(0, 300)));
      resolve({ stdout, stderr });
    });
  });
}

/** DeepSeek 官方 TTS：直接拿 wav */
async function deepseekWav(text) {
  const res = await fetch('https://api.deepseek.com/v1/tools/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DEEPSEEK_KEY}` },
    body: JSON.stringify({ text, voice_id: 'stella', format: 'wav', filter_markdown: true }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`DeepSeek TTS ${res.status}: ${(await res.text()).slice(0, 120)}`);
  return Buffer.from(await res.arrayBuffer());
}

/** edge-tts：先出 mp3，再转 wav（SurfCore 要 wav） */
async function edgeWav(text) {
  const key = sha1(text + EDGE_VOICE);
  const mp3 = path.join(CACHE_DIR, key + '.mp3');
  const wav = path.join(CACHE_DIR, key + '.wav');
  if (fs.existsSync(wav)) return fs.readFileSync(wav);
  if (!fs.existsSync(mp3)) {
    await run(PY, ['-m', 'edge_tts', '--voice', EDGE_VOICE, '--text', text, '--write-media', mp3]);
  }
  await run(FFMPEG, ['-y', '-i', mp3, '-ar', '24000', '-ac', '1', wav]);
  return fs.readFileSync(wav);
}

async function speak(text) {
  const t = String(text || '').trim();
  if (!t) throw new Error('text 为空');
  if (ENGINE === 'deepseek') {
    try {
      return await deepseekWav(t);
    } catch (e) {
      console.log('[tts] 官方合成失败，落回 edge-tts:', e.message);
      return await edgeWav(t);
    }
  }
  return await edgeWav(t);
}

/** 语音识别：把音频字节丢给 DeepSeek ASR，返回文字 */
async function transcribe(buf) {
  if (!DEEPSEEK_KEY) throw new Error('没有 key，无法转写');
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'audio/wav' }), 'a.wav');
  const res = await fetch('https://api.deepseek.com/v1/tools/asr', {
    method: 'POST',
    headers: { Authorization: `Bearer ${DEEPSEEK_KEY}` },
    body: form,
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error(`ASR ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const data = await res.json();
  return String(data?.text || '');
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, engine: ENGINE, edgeVoice: EDGE_VOICE, hasKey: Boolean(DEEPSEEK_KEY) }));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405).end('method not allowed');
    return;
  }
  // 语音转写：请求体就是音频字节
  if (req.url === '/asr' || req.url === '/v1/asr') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const text = await transcribe(Buffer.concat(chunks));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, text }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      // SurfCore 可能传 text 或 texts；兼容一下
      const raw = body.text ?? (Array.isArray(body.texts) ? body.texts.join('') : '');
      const wav = await speak(raw);
      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': wav.length,
        'X-Cached': '0',
      });
      res.end(wav);
    } catch (e) {
      console.log('[tts] 失败:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[tts] 监听 http://${HOST}:${PORT}  引擎=${ENGINE}  音色=${ENGINE === 'deepseek' ? 'stella(海星)' : EDGE_VOICE}`);
});
