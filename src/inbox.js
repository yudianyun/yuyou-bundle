/**
 * inbox.js — 先把消息处理成统一形状，再交给她
 *
 * 之前每种消息各写一条分支（文字/图片/语音/文件/转发），漏一种就丢一种，
 * 而且每条分支各自 push、各自 schedule，很容易不一致。
 *
 * 现在只有一条路：
 *   原始 QQ 消息 → normalize（取图、转写、展开、识别文件）→ { text, media }
 *   → 入队 → 组提示词 → 她读
 *
 * 新增消息类型只需在这里加一段，不用改主流程。
 */

const ASR_URL = 'http://127.0.0.1:8765/asr';

/** 从消息段里挑出各类 */
function partsOf(raw) {
  const segs = Array.isArray(raw?.message) ? raw.message : [];
  const out = { images: [], faces: [], voices: [], files: [], forwards: [], text: '' };
  for (const seg of segs) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text':
        out.text += String(d.text ?? '');
        break;
      case 'image':
        out.images.push({ file: String(d.file ?? ''), url: String(d.url ?? '') });
        break;
      case 'mface':
      case 'face':
        out.faces.push({ file: String(d.file ?? ''), url: String(d.url ?? ''), kind: seg.type });
        break;
      case 'record':
        out.voices.push({ file: String(d.file ?? ''), url: String(d.url ?? '') });
        break;
      case 'file':
        out.files.push(String(d.name ?? d.file ?? '文件'));
        break;
      case 'forward':
        out.forwards.push(String(d.id ?? ''));
        break;
      default:
        break;
    }
  }
  return out;
}

async function transcribe(onebot, voice) {
  try {
    const buf = await onebot.fetchImageBytes(voice);   // 取字节的通用方法
    if (!buf) return '';
    const res = await fetch(ASR_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: buf,
      signal: AbortSignal.timeout(90000),
    });
    const d = await res.json();
    return d?.ok && d.text ? String(d.text).trim() : '';
  } catch {
    return '';
  }
}

/**
 * 把一条原始 QQ 消息变成她能读的东西。
 * @returns {{text: string, media: Array<{buffer: Buffer, mime: string}>, notes: string[], empty: boolean}}
 */
export async function normalize(raw, { onebot, log = () => {} }) {
  const p = partsOf(raw);
  const notes = [];
  const media = [];
  const textBits = [];

  const baseText = p.text.trim();
  if (baseText) textBits.push(baseText);

  // 图片 / 表情：取字节，按真实类型带上
  for (const img of [...p.images, ...p.faces].slice(0, 3)) {
    const buf = await onebot.fetchImageBytes(img);
    if (buf && buf.length > 200) {
      media.push({ buffer: buf });
      textBits.push(img.kind === 'mface' || img.kind === 'face' ? '[表情]' : '[图片]');
    } else {
      textBits.push('[一张图，没取到]');
    }
  }

  // 语音：转写
  for (const v of p.voices.slice(0, 3)) {
    const said = await transcribe(onebot, v);
    textBits.push(said ? `[语音] ${said}` : '[一条语音，没听清]');
    notes.push(said ? 'voice-ok' : 'voice-fail');
  }

  // 转发：展开
  for (const fid of p.forwards.slice(0, 2)) {
    const content = await onebot.expandForward(fid);
    if (content) {
      textBits.push(`[转发的聊天记录]\n${content}`);
      notes.push('forward-ok');
    } else {
      textBits.push('[一条转发，没展开]');
      notes.push('forward-fail');
    }
  }

  // 文件：只报名字
  for (const f of p.files.slice(0, 3)) textBits.push(`[文件] ${f}`);

  const text = textBits.join('\n').trim();
  return {
    text: text || '',
    media,
    notes,
    empty: !text && media.length === 0,
  };
}
