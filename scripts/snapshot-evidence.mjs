// scripts/snapshot-evidence.mjs — 把日志里的关键片段冻结成证据文件
//
// 为什么需要：事故记录里写"某时刻看到 X"，但日志会滚、会被清、会中文乱码。
// 参考的 agentscope 把日志连同 sha256 和冻结日期一起提交，因为
// **读活日志的统计工具，十几分钟后就会过期**。
//
// 用法：
//   node scripts/snapshot-evidence.mjs \
//     --file E:/devtools/yuyou/logs/yuyou.log \
//     --grep "attachment-invalid" \
//     --name f10-image-rejected \
//     --note "图片被 DSH 拒掉的原话，修 F10 之前"
//
// 产物：evidence/<name>.md（带冻结时间、来源、sha256、原文片段）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const PKG = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = path.join(PKG, 'evidence');

function arg(name, fallback = '') {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const file = arg('file');
const grep = arg('grep', '');
const name = arg('name');
const note = arg('note', '');
const max = Number(arg('max', 20)) || 20;
const context = Number(arg('context', 0)) || 0;

if (!file || typeof file !== 'string' || !name || typeof name !== 'string') {
  console.error('用法: node scripts/snapshot-evidence.mjs --file <日志> --name <slug> [--grep 正则] [--max N] [--context N] [--note 说明]');
  process.exit(1);
}
if (!fs.existsSync(file)) {
  console.error('找不到文件：' + file);
  process.exit(1);
}

const raw = fs.readFileSync(file, 'utf8');
const lines = raw.split(/\r?\n/);

let picked;
if (grep) {
  let re;
  try { re = new RegExp(grep, 'i'); } catch (e) { console.error('正则不合法：' + e.message); process.exit(1); }
  const idx = [];
  for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i])) idx.push(i);
  if (!idx.length) {
    console.error('没匹配到任何行，快照没有意义（换关键词或确认日志还在）');
    process.exit(1);
  }
  const keep = new Set();
  for (const i of idx.slice(-max)) {
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j += 1) keep.add(j);
  }
  picked = [...keep].sort((a, b) => a - b).map((i) => lines[i]);
} else {
  picked = lines.slice(-max);
}

const excerpt = picked.join('\n');
const sha = crypto.createHash('sha256').update(excerpt).digest('hex');
const now = new Date().toISOString();

fs.mkdirSync(OUT, { recursive: true });
const target = path.join(OUT, name + '.md');
const doc = [
  '---',
  'captured: ' + now,
  'source: ' + file.replace(/\\/g, '/'),
  'grep: ' + (grep || '(无)'),
  'lines: ' + picked.length,
  'sha256: ' + sha,
  'note: ' + (note || ''),
  '---',
  '',
  '冻结于 ' + now + '。原始日志会滚动/被清，这份是**当时那一瞬间**的拷贝。',
  '校验方式：用 sha256 比对下方代码块内容（含换行）。',
  '',
  '```text',
  excerpt,
  '```',
  '',
].join('\n');

fs.writeFileSync(target, doc, 'utf8');
console.log('已冻结 ' + picked.length + ' 行 → ' + path.relative(PKG, target));
console.log('  sha256 ' + sha.slice(0, 16) + '…');
