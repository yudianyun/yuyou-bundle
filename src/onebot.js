import fs from 'node:fs';
import statusMod from '../mcp/status.js';
/**
 * onebot.js — 连 SnowLuma（QQ 侧），收发消息
 *
 * 只用 OneBot v11 的标准口子：
 *   收：WS /  （正向连接会被 SnowLuma 主动连我们？不，这里我们作为客户端连它的 WS）
 *   发：HTTP POST /send_private_msg、/send_group_msg
 */

export class OneBot {
  constructor({ wsUrl, httpUrl, accessToken, log = console.log, onMessage }) {
    this.wsUrl = wsUrl;
    this.httpUrl = String(httpUrl).replace(/\/+$/, '');
    this.token = accessToken || '';
    this.log = log;
    this.onMessage = onMessage;
    this.selfId = null;
    this.socket = null;
  }

  connect() {
    const ws = new WebSocket(this.wsUrl, {
      headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
    });
    this.socket = ws;

    ws.addEventListener('open', () => { this.log('[qq] 已连上 SnowLuma'); statusMod.mark('ok', 'qq', '已连上 SnowLuma'); });
    ws.addEventListener('message', (ev) => {
      let d;
      try { d = JSON.parse(ev.data); } catch { return; }
      if (d.post_type === 'meta_event' && d.meta_event_type === 'lifecycle') {
        this.selfId = d.self_id;
        this.log(`[qq] 登录账号 ${d.self_id}`);
        return;
      }
      if (d.post_type !== 'message') return;
      const isPrivate = d.message_type === 'private';
      const key = isPrivate ? `private:${d.user_id}` : `group:${d.group_id}`;
      let text = this.#textOf(d.message);
      const segTypes = Array.isArray(d.message) ? d.message.map((x) => x?.type) : [];
      const hasMedia = segTypes.some((t) => ['image', 'mface', 'face', 'record', 'forward'].includes(t));
      if (!text.trim() && !hasMedia) return;
      if (!text.trim()) {
        // 纯图/纯表情：给上层一个占位，别把消息丢了
        text = segTypes.includes('record') ? '[语音]' : segTypes.includes('forward') ? '[转发的聊天记录]' : '[图片]';
      }
      const voices = Array.isArray(d.message)
        ? d.message.filter((seg) => seg?.type === 'record').map((seg) => ({ file: String(seg.data?.file ?? ''), url: String(seg.data?.url ?? '') }))
        : [];
      const files = Array.isArray(d.message)
        ? d.message.filter((seg) => seg?.type === 'file').map((seg) => String(seg.data?.name ?? seg.data?.file ?? '文件'))
        : [];
      const forwards = Array.isArray(d.message)
        ? d.message.filter((seg) => seg?.type === 'forward' || seg?.type === 'json').map((seg) => String(seg.data?.id ?? seg.data?.data ?? ''))
        : [];
      const images = Array.isArray(d.message)
        ? d.message
          .filter((seg) => ['image', 'mface', 'face'].includes(seg?.type))
          .map((seg) => ({
            file: String(seg.data?.file ?? ''),
            url: String(seg.data?.url ?? ''),
            kind: seg.type,
            faceId: String(seg.data?.id ?? ''),
          }))
        : [];
      const atMe = Array.isArray(d.message)
        && d.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === String(this.selfId));
      this.onMessage?.({
        key,
        isPrivate,
        userId: String(d.user_id),
        groupId: d.group_id ? String(d.group_id) : null,
        sender: d.sender?.card || d.sender?.nickname || String(d.user_id),
        text: text.trim(),
        segments: d.message,
        images,
        voices,
        files,
        forwards,
        messageId: d.message_id,
        atMe,
        raw: d,
      });
    });
    ws.addEventListener('close', () => {
      if (this.stopping) { this.log('[qq] 已主动断开'); return; }
      this.log('[qq] 连接断开，5 秒后重连');
      statusMod.mark('degraded', 'qq', '连接断开，重连中');
      setTimeout(() => this.connect(), 5000);
    });
    ws.addEventListener('error', () => {});
  }

  /** 主动断开：发正常 close 帧，别让对端看到 RST */
  close(reason = 'restart') {
    this.stopping = true;
    try {
      if (this.socket) this.socket.close(1000, String(reason).slice(0, 60));
    } catch {}
  }

  #textOf(message) {
    if (typeof message === 'string') return message;
    if (Array.isArray(message)) {
      return message.map((s) => (s?.type === 'text' ? String(s.data?.text ?? '') : '')).join('');
    }
    return '';
  }

  /** 撤回一条消息（说错了就收回来，跟真人一样） */
  /** 问 SnowLuma 这条消息还在不在（在就能引用，哪怕隔了很久） */
  async canQuote(messageId) {
    if (messageId === undefined || messageId === null || messageId === '') return false;
    try {
      const r = await this.#post('/get_msg', { message_id: Number(messageId) });
      return r?.status === 'ok' && Boolean(r?.data);
    } catch {
      return false;
    }
  }

  async recall(messageId) {
    if (!messageId) return false;
    try {
      await this.#post('/delete_msg', { message_id: Number(messageId) });
      return true;
    } catch {
      return false;
    }
  }

  /** 补历史：拿最近若干条（重启期间错过的） */
  async fetchHistory(key, count = 30) {
    const [kind, id] = String(key).split(':');
    const endpoint = kind === 'group' ? '/get_group_msg_history' : '/get_friend_msg_history';
    const body = kind === 'group' ? { group_id: Number(id), count } : { user_id: Number(id), count };
    try {
      const d = await this.#post(endpoint, body);
      const msgs = d?.data?.messages || [];
      return msgs.map((m) => {
        const segs = Array.isArray(m?.message) ? m.message : [];
        const typed = typeof m?.message === 'string' ? m.message : segs.filter((x) => x?.type === 'text').map((x) => x.data?.text).join('');
        const imgs = segs.filter((x) => x?.type === 'image').map((x) => ({ file: String(x.data?.file ?? ''), url: String(x.data?.url ?? '') }));
        const text = typed.trim() || (imgs.length ? '[图片]' : '');
        return {
          isSelf: String(m?.sender?.user_id) === String(this.selfId),
          from: m?.sender?.card || m?.sender?.nickname || String(m?.sender?.user_id || ''),
          text,
          images: imgs,
          rawSegments: segs,
          userId: String(m?.sender?.user_id || ''),
          time: Number(m?.time) * 1000 || 0,
          messageId: m?.message_id,
        };
      }).filter((m) => m.text || (m.images && m.images.length));
    } catch {
      return [];
    }
  }

  /** 展开合并转发，返回纯文本 */
  async expandForward(id) {
    if (!id) return '';
    try {
      const d = await this.#post('/get_forward_msg', { id });
      const msgs = d?.data?.messages || d?.data || [];
      const lines = [];
      for (const m of Array.isArray(msgs) ? msgs : []) {
        const sender = m?.sender?.nickname || m?.sender?.card || '';
        const txt = typeof m?.message === 'string'
          ? m.message
          : (Array.isArray(m?.message) ? m.message.filter((x) => x?.type === 'text').map((x) => x.data?.text).join('') : '');
        if (txt) lines.push(`${sender}：${String(txt).slice(0, 120)}`);
        if (lines.length >= 12) break;
      }
      return lines.join('\n');
    } catch {
      return '';
    }
  }

  /** 取图片字节：先问网关要缓存文件，再退 URL */
  async fetchImageBytes(img) {
    try {
      if (img?.file) {
        const d = await this.#post('/get_image', { file: img.file });
        const data = d?.data || {};
        if (data.base64) return Buffer.from(data.base64, 'base64');
        const b64 = typeof data.file === 'string' && data.file.startsWith('base64://') ? data.file.slice(9) : '';
        if (b64) return Buffer.from(b64, 'base64');
        const p = String(data.file || data.path || '');
        if (p && fs.existsSync(p)) return fs.readFileSync(p);
      }
    } catch {}
    if (img?.url) {
      try {
        const res = await fetch(img.url, { signal: AbortSignal.timeout(30000) });
        if (res.ok) return Buffer.from(await res.arrayBuffer());
      } catch {}
    }
    return null;
  }

  async #post(endpoint, body) {
    const res = await fetch(`${this.httpUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const d = await res.json().catch(() => ({}));
    if (d?.status !== 'ok' && d?.retcode !== 0) {
      throw new Error(`${endpoint} 失败: ${d?.wording || d?.retcode || res.status}`);
    }
    return d;
  }

  async sendPrivate(userId, text) {
    return this.#post('/send_private_msg', { user_id: Number(userId), message: [{ type: 'text', data: { text } }] });
  }

  async sendGroup(groupId, text) {
    return this.#post('/send_group_msg', { group_id: Number(groupId), message: [{ type: 'text', data: { text } }] });
  }

  async send(key, text, replyTo = null) {
    const [kind, id] = String(key).split(':');
    const segs = [];
    if (replyTo) segs.push({ type: 'reply', data: { id: String(replyTo) } });
    segs.push({ type: 'text', data: { text } });
    if (replyTo) return this.sendSegments(key, segs);
    if (kind === 'group') return this.sendGroup(id, text);
    return this.sendPrivate(id, text);
  }

  /** 通用的消息段发送（语音 / 图片 / @ 都用它） */
  async sendSegments(key, segments) {
    const [kind, id] = String(key).split(':');
    const endpoint = kind === 'group' ? '/send_group_msg' : '/send_private_msg';
    const body = kind === 'group'
      ? { group_id: Number(id), message: segments }
      : { user_id: Number(id), message: segments };
    return this.#post(endpoint, body);
  }

  /** 发语音：传本地文件路径 */
  async sendVoice(key, filePath, { asFile = true } = {}) {
    const file = asFile ? `file:///${String(filePath).replace(/\\/g, '/')}` : filePath;
    return this.sendSegments(key, [{ type: 'record', data: { file } }]);
  }

  /** 发图：本地路径或 base64:// */
  async sendImage(key, fileOrBase64) {
    const file = String(fileOrBase64).startsWith('base64://') || String(fileOrBase64).startsWith('file://')
      ? String(fileOrBase64)
      : `file:///${String(fileOrBase64).replace(/\\/g, '/')}`;
    return this.sendSegments(key, [{ type: 'image', data: { file } }]);
  }
}
