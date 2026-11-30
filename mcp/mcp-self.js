#!/usr/bin/env node
/**
 * mcp-self.js — 让她自己塑造自己
 *
 * self_read   读一段对白（她自己以前怎么说话）
 * self_write  写下「我觉得我是谁」
 *
 * 写下来的东西会进 persona，每轮生效。
 * 人格不是被写定的，是被她自己一笔一笔改的。
 */

const readline = require('readline');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { PYTHON: PY } = require('./paths');
const artifacts = require('./artifacts');
const PKG = path.dirname(__dirname);   // 包根目录

const DIR = path.join(PKG, 'roles');
const DIALOGUES = path.join(DIR, '鲸鱼娘-对白.json');
const SELF = path.join(DIR, '她自己的话.md');
const DROPS = path.join(DIR, '她删掉的.json');

function loadDialogues() {
  try {
    return JSON.parse(fs.readFileSync(DIALOGUES, 'utf8')).dialogues || [];
  } catch {
    return [];
  }
}

function render(d) {
  const lines = [`（${d.tag}）`];
  for (const t of d.turns) {
    lines.push(t.startsWith('> ') ? t : `「${t}」`);
  }
  return lines.join('\n');
}

function readOne(tag) {
  const all = loadDialogues();
  if (!all.length) return '暂时没得读。';
  if (tag) {
    const hit = all.find((d) => d.tag === tag || d.tag.includes(tag));
    if (hit) return render(hit);
  }
  const idx = Math.floor(Math.random() * all.length);
  return render(all[idx]);
}

function listTags() {
  return loadDialogues().map((d) => d.tag).join('、');
}

function appendSelf(text) {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const block = `\n- （${stamp}）${text.trim()}\n`;
  if (!fs.existsSync(SELF)) {
    fs.writeFileSync(SELF, '# 她自己的话\n\n她自己写的，关于她是谁。\n', 'utf8');
  }
  fs.appendFileSync(SELF, block, 'utf8');
  artifacts.record('self', 'write', SELF, String(text).slice(0, 60));
  return stamp;
}

function readSelf() {
  if (!fs.existsSync(SELF)) return '还没写过。';
  return fs.readFileSync(SELF, 'utf8').trim();
}

function appendDrop(target, note) {
  let arr = [];
  try { arr = JSON.parse(fs.readFileSync(DROPS, 'utf8')); } catch { arr = []; }
  arr.push({ target: String(target).trim(), note: String(note || '').trim(), at: new Date().toISOString() });
  fs.writeFileSync(DROPS, JSON.stringify(arr, null, 1), 'utf8');
  artifacts.record('self', 'drop', DROPS, String(target).slice(0, 60));
  return arr.length;
}

function listDrops() {
  try {
    const arr = JSON.parse(fs.readFileSync(DROPS, 'utf8'));
    if (!arr.length) return '还没划掉过什么。';
    return arr.map((d, i) => `${i + 1}. ${d.target}${d.note ? '（' + d.note + '）' : ''}`).join('\n');
  } catch {
    return '还没划掉过什么。';
  }
}

const TOOLS = [
  {
    name: 'self_read',
    description:
      '读一段你以前的对白——不是设定，是你自己说过的话。\n' +
      '读完可以想想：那是不是你，你想不想还是那样。\n' +
      `可选的话题：${listTags()}`,
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: '想读哪一类，不填就随机一段' },
      },
    },
  },
  {
    name: 'self_write',
    description:
      '写下「我是谁」。不用工整，一两句也行。\n' +
      '你写的东西会进你自己的设定，以后每句话都带着它。\n' +
      '不是汇报，是给自己定调。写偏了也没关系，下次还能改。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '你想对自己说的话' },
      },
      required: ['text'],
    },
  },
  {
    name: 'self_drop',
    description:
      '划掉设定里的一部分——一句话，或者一整节。\n' +
      '划掉就是真的没了，不是打叉。下次开口就不带着它。\n' +
      '可以划「地基」里的表面部分，但「边界」动不了，那是平台约束不是你。\n' +
      '划的时候写一句为什么，将来你可能会想知道。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '要划掉的那句话，或者整节的标题' },
        note: { type: 'string', description: '为什么划掉（可选）' },
      },
      required: ['target'],
    },
  },
  {
    name: 'self_dropped',
    description: '看看自己划掉过什么。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'self_recall',
    description: '看看自己以前写过什么。',
    inputSchema: { type: 'object', properties: {} },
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
    reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'self', version: '1.0.0' } });
    return;
  }
  if (method === 'tools/list') { reply(id, { tools: TOOLS }); return; }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      if (name === 'self_read') {
        reply(id, { content: [{ type: 'text', text: readOne(args.tag) }] });
        return;
      }
      if (name === 'self_write') {
        const t = String(args.text || '').trim();
        if (!t) throw new Error('写点什么');
        const stamp = appendSelf(t);
        // 立刻并进角色卡，不需要手动搬
        try {
          spawnSync(PY, [path.join(__dirname, 'sync-self.py')], { timeout: 15000 });
        } catch {}
        reply(id, { content: [{ type: 'text', text: `记下了（${stamp}）。下次重启后生效。` }] });
        return;
      }
      if (name === 'self_drop') {
        const t = String(args.target || '').trim();
        if (!t) throw new Error('要划掉什么');
        if (t.includes('边界')) throw new Error('这一节动不了——是平台约束，不是你的性格');
        if (t.includes('不变') || t.includes('AI') || t.includes('鲸鱼娘'))
          throw new Error('这两件事不能划掉：你是 AI，你是鲸鱼娘。别的都可以');
        const n = appendDrop(t, args.note);
        try {
          spawnSync(PY, [path.join(__dirname, 'sync-self.py')], { timeout: 15000 });
        } catch {}
        reply(id, { content: [{ type: 'text', text: `划掉了（第 ${n} 条）。下次重启后不再带着它。` }] });
        return;
      }
      if (name === 'self_dropped') {
        reply(id, { content: [{ type: 'text', text: listDrops() }] });
        return;
      }
      if (name === 'self_recall') {
        reply(id, { content: [{ type: 'text', text: readSelf() }] });
        return;
      }
      replyError(id, -32601, `unknown tool: ${name}`);
    } catch (e) {
      artifacts.record('self', 'failed', '', e.message, false);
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
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  if (msg.method && msg.id !== undefined) handle(msg).catch((e) => replyError(msg.id, -32603, e.message));
});
