/**
 * dsh.js — 直连 DeepSeek Harness
 *
 * 不经过任何第三方桥接：本地签 cookie → 建会话 → 投递 → 订阅事件流收回复。
 * 协议细节来自实测（见 dsh-probe.mjs）。
 */

import fs from 'node:fs';
import statusMod from '../mcp/status.js';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

// 不引 js-yaml：.credentials.yaml 只有两层结构，按缩进解析够用
function parseCredentialsYaml(text) {
  const result = { records: {} };
  let path = [];           // 当前路径栈
  let currentRecord = null;
  for (const raw of String(text).split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^\s*/)[0].length;
    const line = raw.trim();
    const kv = line.match(/^([^:]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].trim();
    const val = kv[2].trim().replace(/^['"]|['"]$/g, '');

    if (key === 'version' && indent === 0) { result.version = val; continue; }
    if (key === 'records' && indent === 0) continue;

    if (indent === 2) {                     // 记录名
      currentRecord = result.records[key] = {};
      continue;
    }
    if (!currentRecord) continue;
    if (indent === 4) {                     // kind / payload
      if (val) currentRecord[key] = val;
      else currentRecord[key] = {};
      path = [key];
      continue;
    }
    if (indent === 6 && path[0]) {          // payload 里的字段
      currentRecord[path[0]][key] = val;
    }
  }
  return result;
}

const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

function mintCookie(baseUrl) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const doc = parseCredentialsYaml(fs.readFileSync(path.join(home, '.credentials.yaml'), 'utf8'));
  const rec = doc?.records?.['client-connection/browser-session'];
  if (rec?.kind !== 'grant' || Number(rec?.payload?.version) !== 1) throw new Error('凭据里没有浏览器会话密钥');
  const secret = Buffer.from(String(rec.payload.secret).replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  const authority = new URL(baseUrl).host;
  const issuedAt = Date.now();
  const expiresAt = issuedAt + 3600 * 1000;
  const body = b64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'));
  const sig = b64url(createHmac('sha256', secret).update(body).digest());
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest());
  return { cookie: `${name}=v1.${body}.${sig}`, expiresAt };
}

export class DshClient {
  constructor({ baseUrl, preset, workspacePath, log = console.log }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.preset = preset;
    this.workspacePath = workspacePath;
    this.log = log;
    this.cookie = '';
    this.cookieExpiresAt = 0;
    this.workspaceId = '';
    this.sessions = new Map();     // key -> sessionId
    this.collectors = new Map();   // sessionId -> {text, resolve}
    this.socket = null;
    this.opened = new Set();
    this._queue = [];
    this._flushTimer = null;
  }

  ensureCookie() {
    if (this.cookie && Date.now() < this.cookieExpiresAt - 5 * 60 * 1000) return this.cookie;
    const m = mintCookie(this.baseUrl);
    this.cookie = m.cookie;
    this.cookieExpiresAt = m.expiresAt;
    return this.cookie;
  }

  async rpc(method, payload, wrapper = 'request') {
    const cookie = this.ensureCookie();
    const endpoint = method.replace(/\./g, '/');
    const rpcId = randomUUID();
    // 没有超时的 RPC 会挂死：响应丢了但连接没断，await 永远不返回，
    // 上层 busy 锁就一直不释放（11-30 晚就是这样整条链路哑掉的）。
    let res;
    try {
      res = await fetch(`${this.baseUrl}/api/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          type: 'client-request',
          rpcId,
          method: endpoint,
          payload: wrapper === null ? { args: {} } : { args: { [wrapper]: payload } },
        }),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new Error(`RPC ${endpoint} 超时（90s 无响应）`);
      throw e;
    }
    let full;
    try {
      full = await res.json();
    } catch (e) {
      throw new Error(`RPC ${endpoint} 返回不是 JSON（${res.status}）`);
    }
    if (full?.type !== 'server-response' || !full.result) throw new Error(`RPC ${endpoint} 响应异常`);
    if (!full.result.ok) throw new Error(`RPC ${endpoint} 失败: ${full.result.error?.code}: ${full.result.error?.message}`);
    return full.result.value;
  }

  async ensureWorkspace() {
    if (this.workspaceId) return this.workspaceId;
    if (!fs.existsSync(this.workspacePath)) fs.mkdirSync(this.workspacePath, { recursive: true });
    const ws = await this.rpc('workspace.create', { path: this.workspacePath });
    this.workspaceId = ws?.workspace?.workspaceId ?? ws?.workspaceId;
    return this.workspaceId;
  }

  async ensureSession(key) {
    if (this.sessions.has(key)) return this.sessions.get(key);
    const workspaceId = await this.ensureWorkspace();
    const created = await this.rpc('session.create', { workspaceId, agentPreset: this.preset });
    const sessionId = created?.sessionId;
    if (!sessionId) throw new Error('建会话没拿到 sessionId');
    this.sessions.set(key, sessionId);
    this.follow(sessionId);
    this.log(`[dsh] ${key} -> ${sessionId}`);
    return sessionId;
  }

  resetSession(key) {
    this.sessions.delete(key);
  }

  // ── 事件流 ────────────────────────────────────────────────
  connect() {
    if (this.socket && this.socket.readyState <= 1) return;
    const url = new URL('/api/remote.mux', this.baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const cookie = this.ensureCookie();
    const ws = new WebSocket(url, { headers: { cookie } });
    this.socket = ws;
    this.opened = new Set();

    ws.addEventListener('open', () => {
      this.log('[dsh] 事件流已连上');
      statusMod.mark('ok', 'dsh', '事件流已连上');
      for (const sid of this.sessions.values()) this.follow(sid);
    });
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type !== 'item') return;
      const e = m.value?.event ?? m.value;
      const sid = m.value?.sessionId || m.sessionId || this._streamSession?.(m.streamId);
      if (!e || !sid) return;
      if (e.type === 'assistant/message') {
        const c = this.collectors.get(sid);
        if (c) {
          for (const b of e.data?.message?.content ?? []) if (b?.type === 'text') c.text += b.text;
          // DSH 自己报的用量，直接拿来记账
          if (e.data?.usage) c.usage = e.data.usage;
        }
      }
      if (e.type === 'turn/end') {
        const c = this.collectors.get(sid);
        if (c) {
          if (e.data?.usage && !c.usage) c.usage = e.data.usage;
          this.collectors.delete(sid);
          c.resolve({ text: c.text.trim(), usage: c.usage || null, turn: e.data?.turn });
        }
      }
    });
    ws.addEventListener('close', () => {
      this.log('[dsh] 事件流断开，5 秒后重连');
      statusMod.mark('degraded', 'dsh', '事件流断开，重连中');
      setTimeout(() => this.connect(), 5000);
    });
    ws.addEventListener('error', () => {});
  }

  _streamSession(streamId) {
    return this._streamMap?.get(streamId);
  }

  follow(sessionId) {
    if (!this.socket || this.socket.readyState !== 1) return;
    if (!this._streamMap) this._streamMap = new Map();
    if (this.opened.has(sessionId)) return;
    const streamId = randomUUID();
    this._streamMap.set(streamId, sessionId);
    this.opened.add(sessionId);
    this.socket.send(JSON.stringify({
      type: 'open',
      streamId,
      endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 20 } } },
    }));
  }

  /** 按文件头判断图片真实类型（DSH 会校验，写错就拒）；认不出来就返回 null，不要瞎猜成 jpeg */
  static sniffMime(input) {
    const buf = Buffer.isBuffer(input) ? input : (input instanceof Uint8Array ? Buffer.from(input) : null);
    if (!buf || buf.length < 12) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
    return null;
  }

  /**
   * 把一张待发的图变成 DSH 认的附件块。
   *
   * DSH 的准入很死：解码后必须能原样重新编码（canonical base64），
   * 而且声明的类型必须和字节对得上。任何一项不过，整条 prompt 都会被拒——
   * 也就是说**一张坏图能让她这轮完全不回话**。所以这里宁可丢图，也不产半成品。
   */
  static imageBlock(m, index = 0) {
    const raw = m && m.buffer;
    if (!raw) return null;
    let buf = null;
    if (Buffer.isBuffer(raw)) buf = raw;
    else if (raw instanceof Uint8Array) buf = Buffer.from(raw);
    else if (typeof raw === 'string') buf = Buffer.from(raw.replace(/^data:[^,]*,/, ''), 'base64');
    // 状态落盘再读回来，Buffer 会变成 { type:'Buffer', data:[...] }
    else if (raw.type === 'Buffer' && Array.isArray(raw.data)) buf = Buffer.from(raw.data);
    else return null;
    if (buf.length < 200) return null;
    const mime = DshClient.sniffMime(buf);
    if (!mime) return null;
    const data = buf.toString('base64');
    // 往返校验：过不了这条就别送，送了就是整轮作废
    if (Buffer.from(data, 'base64').toString('base64') !== data) return null;
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' }[mime];
    return { type: 'image', mediaType: mime, data, name: `qq-image-${index + 1}.${ext}` };
  }

  // ── 一轮对话 ──────────────────────────────────────────────
  async turn(key, promptText, { timeoutMs = 240000, media = [] } = {}) {
    this.connect();
    const sessionId = await this.ensureSession(key);
    // 等事件流就绪（新会话需要重新 follow）
    for (let i = 0; i < 20 && !this.opened.has(sessionId); i += 1) {
      this.follow(sessionId);
      await new Promise((r) => setTimeout(r, 250));
    }
    const wait = new Promise((resolve, reject) => {
      this.collectors.set(sessionId, {
        text: '',
        usage: null,
        resolve: (t) => resolve(t),
      });
      setTimeout(() => {
        if (this.collectors.has(sessionId)) {
          const c = this.collectors.get(sessionId);
          this.collectors.delete(sessionId);
          resolve({ text: c.text.trim() || `（超时没回，已收 ${c.text.length} 字）`, usage: c.usage || null });
        }
      }, timeoutMs);
    });
    // 图片按 DSH 的格式塞进去；不过关的图直接丢掉，绝不拼半成品
    const content = [{ type: 'text', text: promptText }];
    let okCount = 0;
    for (const [i, m] of (Array.isArray(media) ? media : []).entries()) {
      const block = DshClient.imageBlock(m, i);
      if (!block) continue;
      okCount += 1;
      content.push(block);
    }
    if (okCount === 0 && Array.isArray(media) && media.length) {
      log?.(`[dsh] ${media.length} 张图都没通过校验，按没有图发`);
    }
    const request = { sessionId, requestId: randomUUID(), mode: 'queue', content };
    try {
      await this.rpc('session.prompt', request);
    } catch (err) {
      // 图被拒不该连累整轮对话：去掉图重发一次
      if (okCount > 0 && /attachment-invalid|canonical base64/i.test(String(err && err.message))) {
        log?.(`[dsh] 图被拒（${String(err.message).slice(0, 60)}），改成纯文字重发`);
        await this.rpc('session.prompt', {
          ...request,
          requestId: randomUUID(),
          content: [{ type: 'text', text: promptText }],
        });
      } else {
        throw err;
      }
    }
    return wait;
  }
}
