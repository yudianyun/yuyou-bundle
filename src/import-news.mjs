/**
 * import-news.mjs — 把当天热点写进记忆
 *
 * 书里的东西可以慢慢读，新闻不行：过了这两天就没人聊了。
 * 所以单独一条路：抓到的新闻事实 → 让她用自己的话讲一遍 → 进记忆，
 * 重要度压低一点，让它比书自然散得快。
 *
 * 用法：
 *   node src/import-news.mjs --dsh-url=http://127.0.0.1:55372
 *   node src/import-news.mjs --dry
 */
import fs from 'node:fs';
import path from 'node:path';
import { DshClient } from './dsh.js';
import { Memory } from './memory.js';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = a.match(/^--([^=]+)=?(.*)$/);
  return m ? [m[1], m[2] || true] : [a, true];
}));

const FILE = path.join(ROOT, 'data', 'news-digest.json');
if (!fs.existsSync(FILE)) {
  console.log('没有 data/news-digest.json，先写一份');
  process.exit(0);
}
const items = JSON.parse(fs.readFileSync(FILE, 'utf8'));
if (!items.length) process.exit(0);

const prompt = [
  '下面是我今天看到的两三条新闻事实。对每一条，用我自己的话写四样：',
  '',
  items.map((it, i) => `${i + 1}. 【${it.title}】${it.facts}`).join('\n\n'),
  '',
  '四样：',
  '1. scene：这件事到底发生了什么（≤70 字，具体到人、动作、结果，别空泛）',
  '2. want：我想跟人说的那一句（≤40 字，从我看到的细节出发）',
  '3. why：我为什么想说（≤40 字，写成"从……看出……"的完整理由，不许孤立的评价词）',
  '4. ask：可以问对方的一句（≤30 字；如果没什么好问的就留空）',
  '',
  '要求：只用上面给的事实，不要编数字、人名、地名。只要 JSON 数组：',
  '[{"i":序号,"scene":"","want":"","why":"","ask":""}]',
].join('\n');

const dsh = new DshClient({
  baseUrl: args['dsh-url'] || 'http://127.0.0.1:55372',
  preset: cfg.dsh.preset,
  workspacePath: cfg.dsh.workspacePath,
  log: () => {},
});

const r = await dsh.turn(`news:${Math.floor(Date.now() / 1000)}`, prompt, { timeoutMs: 150000 });
const text = String(r.text || r);
const a = text.indexOf('[');
const b = text.lastIndexOf(']');
const got = a >= 0 && b > a ? JSON.parse(text.slice(a, b + 1)) : null;
if (!Array.isArray(got)) {
  console.log('返回不是 JSON：' + text.slice(0, 200));
  process.exit(1);
}

const out = [];
for (const g of got) {
  const it = items[Number(g.i) - 1];
  if (!it || !g.want) continue;
  out.push({ ...it, ...g });
}

console.log('生成 ' + out.length + ' 条');
const sample = out[0];
if (sample) {
  console.log('\n样例：');
  console.log('  ' + sample.title);
  console.log('  场景：' + sample.scene);
  console.log('  想说：' + sample.want + '（因为：' + sample.why + '）');
  if (sample.ask) console.log('  想问：' + sample.ask);
}

if (args.dry) {
  console.log('\n（--dry，不写记忆）');
  process.exit(0);
}

const memory = new Memory({ root: ROOT, config: { ...cfg, log: () => {} } });
const KEY = `private:${cfg.ownerQQ}`;
let n = 0;
for (const t of out) {
  const tag = `【${t.date} 新闻·${t.source}】`;
  memory.append({ key: KEY, who: '想聊', text: `${tag}《${t.title}》：${t.scene}；我想说：${t.want}（因为：${t.why}）`.slice(0, 260), isSelf: false });
  n += 1;
  if (t.ask) {
    memory.append({ key: KEY, who: '想问', text: `${tag}《${t.title}》：想问：${t.ask}`.slice(0, 200), isSelf: false });
    n += 1;
  }
}
console.log(`写进记忆 ${n} 条`);
