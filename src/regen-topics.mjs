/**
 * regen-topics.mjs — 用原文重新生成「想聊 / 想问」，并带上"为什么想说"
 *
 * 旧的那 50 条只有一句中文概括：说不出出自哪本书，也说不清为什么想聊。
 * 训练记录里早就写过：转述读起来通顺，所以自己没警觉；要原文。
 *
 * 这一版每条记忆的形态：
 *   想聊：《卢济塔尼亚人之歌》「原文摘录」——我想接着说：<她的话>（因为：<她的话>）
 *   想问：《卢济塔尼亚人之歌》——想问：<她的话>
 *
 * 出处、原文、她的理由，三样在同一行里，问得到。
 *
 * 用法：
 *   node src/regen-topics.mjs --base-url=http://127.0.0.1:58946 --dry
 *   node src/regen-topics.mjs --base-url=http://127.0.0.1:58946
 */

import fs from 'node:fs';
import path from 'node:path';
import { DshClient } from './dsh.js';
import { Memory } from './memory.js';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)=?(.*)$/);
    return m ? [m[1], m[2] || true] : [a, true];
  }),
);

const BASE = args['base-url'] || 'http://127.0.0.1:3919';
const DRY = Boolean(args.dry);
const READINGS_N = Number(args['readings'] || 30);
const EXTRACTS_N = Number(args['extracts'] || 40);
const BATCH = 10;
const KEY = `private:${cfg.ownerQQ}`;

// ── 素材 ───────────────────────────────────────────────
function collect() {
  const items = [];

  // 1) 世界名著：她读过、写过笔记的段落（有原文 + 她自己当时的话）
  try {
    const lines = fs.readFileSync(path.join(ROOT, 'library', 'notes', 'readings.jsonl'), 'utf8')
      .split(/\r?\n/).filter(Boolean);
    for (const line of lines.slice(0, READINGS_N)) {
      const d = JSON.parse(line);
      if (!d.book || !d.excerpt) continue;
      items.push({ book: d.book, excerpt: String(d.excerpt).slice(0, 220), note: String(d.note || '').slice(0, 160) });
    }
  } catch {}

  // 2) 中文古典：摘句库（source + excerpt）
  try {
    const dir = path.join(ROOT, 'library', 'extracts');
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const arr = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      for (const e of arr.slice(0, EXTRACTS_N)) {
        if (!e || !e.source || !e.excerpt) continue;
        items.push({ book: e.source, excerpt: String(e.excerpt).slice(0, 200), note: '' });
      }
      break;   // 一批就够，别把 400 条全跑
    }
  } catch {}

  return items;
}

// ── 生成 ───────────────────────────────────────────────
function promptFor(batch) {
  const list = batch.map((it, i) => [
    `第 ${i + 1} 条`,
    `书：${it.book}`,
    `原文：${it.excerpt}`,
    it.note ? `我读的时候记下：${it.note}` : '',
  ].filter(Boolean).join('\n')).join('\n\n');

  return `下面是几段我读过的原文。对每一条，用我自己的口吻写四样：

1. scene：这段里到底发生了什么／在说什么（≤60 字，**要具体到人、事、动作**，
   像"他拿命去赌，对面先软了"这样。不要抽象成主题，不要写"讨论了……"）
2. want：我想接着聊的那句（≤40 字，从上面那个具体场面出发）
3. ask：我想反问对方的一句（≤30 字，具体，能接话）
4. why：我为什么想说这个（≤40 字，第一人称）
   **必须写成"从……看出……"的完整理由**，例如"他一句骂人的话没有，只把日子填满，我才觉出冷"
   **禁止**用孤立的评价词收尾（狠、绝、妙、厉害、高级……）——那种词前面没有铺垫，读起来像硬贴


要求：
- scene 必须能让没读过的人也听懂发生了什么，这是最要紧的一项
- scene / want / why 三句之间要有因果关系：看到什么 → 想说什么 → 为什么这么想
  不要三个并列的观察堆在一起
- 必须扣住上面给的原文，不要另编内容；书名用我给的，别自己换
- 不要写成读后感，不要用"这段话告诉我们"这类腔调
- 只要 JSON 数组，每项 {"i":序号,"scene":"","want":"","ask":"","why":""}，不要别的字

${list}`;
}

function parseJsonArray(text) {
  const s = String(text || '');
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

async function main() {
  const items = collect();
  console.log(`素材 ${items.length} 条（世界名著 ${Math.min(READINGS_N, 30)} / 中文摘句 ${Math.min(EXTRACTS_N, 40)}）`);
  if (!items.length) {
    console.log('没有素材，先跑 read-classics / read-for-life');
    return;
  }

  const dsh = new DshClient({
    baseUrl: args['dsh-url'] || 'http://127.0.0.1:58946',
    preset: cfg.dsh.preset,
    workspacePath: cfg.dsh.workspacePath,
    log: () => {},
  });

  const out = [];
  for (let i = 0; i < items.length; i += BATCH) {
    const batch = items.slice(i, i + BATCH);
    process.stdout.write(`第 ${i + 1}~${i + batch.length} 条… `);
    let got = null;
    try {
      const r = await dsh.turn(`regen:topics:${Math.floor(Date.now() / 1000)}`, promptFor(batch), { timeoutMs: 180000 });
      got = parseJsonArray(r.text || r);
    } catch (e) {
      console.log('失败：' + (e.message || e));
      continue;
    }
    if (!got) {
      console.log('返回的不是 JSON，跳过这批');
      continue;
    }
    let n = 0;
    for (const g of got) {
      const idx = Number(g.i) - 1;
      if (!Number.isInteger(idx) || idx < 0 || idx >= batch.length) continue;
      const it = batch[idx];
      if (!g.want) continue;
      out.push({ ...it, scene: String(g.scene || '').slice(0, 80), want: String(g.want).slice(0, 60), ask: String(g.ask || '').slice(0, 60), why: String(g.why || '').slice(0, 60) });
      n += 1;
    }
    console.log(`拿到 ${n} 条`);
  }

  console.log(`\n共生成 ${out.length} 条`);
  if (!out.length) return;

  const sample = out[0];
  console.log('\n样例：');
  console.log(`  《${sample.book}》`);
  console.log(`  原文：${sample.excerpt.slice(0, 80)}`);
  console.log(`  想聊：${sample.want}（因为：${sample.why}）`);
  console.log(`  想问：${sample.ask}`);

  fs.writeFileSync(path.join(ROOT, 'data', 'topic-drafts.json'), JSON.stringify(out, null, 1), 'utf8');
  console.log('\n草稿写到 data/topic-drafts.json');

  if (DRY) {
    console.log('（--dry，不写记忆）');
    return;
  }

  // ── 写记忆 ──────────────────────────────────────────
  const memFile = path.join(ROOT, 'data', 'memory.jsonl');
  const backup = `${memFile}.bak-${Date.now()}`;
  if (fs.existsSync(memFile)) fs.copyFileSync(memFile, backup);
  console.log(`旧记忆已备份：${path.basename(backup)}`);

  const kept = fs.existsSync(memFile)
    ? fs.readFileSync(memFile, 'utf8').split(/\r?\n/).filter(Boolean)
      .filter((l) => {
        try {
          const d = JSON.parse(l);
          return d.who !== '想聊' && d.who !== '想问';
        } catch { return true; }
      })
    : [];

  // 先把旧话题从文件里剔掉，再追加新的——否则新旧会并存（第一次跑就踩了：50 条旧的没删）
  fs.writeFileSync(memFile, kept.join('\n') + (kept.length ? '\n' : ''), 'utf8');
  console.log(`旧话题已剔除，保留其它记忆 ${kept.length} 条`);

  const memory = new Memory({ root: ROOT, config: { ...cfg, log: () => {} } });
  let wrote = 0;
  for (const t of out) {
    const chat = `《${t.book}》场景：${t.scene || '原文里那一段'}；我想接着说：${t.want}（因为：${t.why || '原文里那一点'}）`;
    memory.append({ key: KEY, who: '想聊', text: chat.slice(0, 240), isSelf: false });
    wrote += 1;
    if (t.ask) {
      memory.append({ key: KEY, who: '想问', text: `《${t.book}》场景：${t.scene || ''}；想问：${t.ask}`.slice(0, 220), isSelf: false });
      wrote += 1;
    }
  }
  console.log(`写进记忆 ${wrote} 条（想聊 ${out.length} / 想问 ${out.filter((t) => t.ask).length}）`);
}

main().catch((e) => {
  console.error('出错：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
