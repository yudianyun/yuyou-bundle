// scripts/check-records.mjs — 检查事故记录本身的质量
//
// 为什么需要：agentscope 那份记录里有一条硬门——任何一类失败少于两条带跑过的记录，
// CI 直接失败。它保护的不是代码，是"这份记录还值不值得信"。
//
// 我们的对应标准（写在 FAILURES.md 的「怎么用这份」里）：
//   症状 / 根因 / 守在哪 —— 缺一不可
//   守在哪为空 ⇒ 这条还会再犯
//
// 用法：node scripts/check-records.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FILE = path.join(PKG, 'FAILURES.md');

if (!fs.existsSync(FILE)) {
  console.error('missing ' + FILE);
  process.exit(1);
}

const text = fs.readFileSync(FILE, 'utf8');
// 注意：按 CRLF 切分。若只按 \n 切，行尾残留的 \r 会让 (.*)$ 匹配失败，
// 结果是一条都读不出来，而脚本还会打印"全部合格"。
const lines = text.split(/\r?\n/);

const rows = [];
for (const line of lines) {
  const m = line.match(/^\|\s*(F\d+)\s*\|(.*)$/);
  if (!m) continue;
  const cells = line.split('|').slice(1, -1).map((c) => c.trim());
  if (cells.length < 4) continue;
  rows.push({ id: cells[0], symptom: cells[1], cause: cells[2], guard: cells[3] });
}

const problems = [];
for (const r of rows) {
  if (!r.symptom) problems.push(r.id + ': 没有写症状');
  if (!r.cause) problems.push(r.id + ': 没有写根因');
  if (!r.guard || /^(—|-|无|暂无)$/.test(r.guard)) problems.push(r.id + ': 没有守在哪（这条还会再犯）');
}

const reproStart = text.indexOf('## 哪些是');
if (reproStart < 0) {
  console.error('找不到「哪些是可复跑的」章节，无法统计');
  process.exit(1);
}
// 到下一个二级标题为止：后面还有「证据快照」等章节，不能把它们的表算进来
const nextHeading = text.indexOf('## ', reproStart + 3);
const reproEnd = nextHeading > 0 ? nextHeading : text.length;
const reproSection = text.slice(reproStart, reproEnd);
const reproducible = new Set([...reproSection.matchAll(/\|\s*(F\d+)\s*\|/g)].map((m) => m[1]));

// 证据快照：正文里引用的 evidence/*.md 必须真实存在
const evidenceLinks = [...text.matchAll(/\]\(evidence\/([^)]+\.md)\)/g)].map((m) => m[1]);
const missingEvidence = [...new Set(evidenceLinks)].filter((f) => !fs.existsSync(path.join(PKG, 'evidence', f)));

console.log('事故条目：' + rows.length + ' 条');
console.log('其中可复跑：' + reproducible.size + ' 条（' + [...reproducible].join(' ') + '）');
console.log('纯叙述：' + (rows.length - reproducible.size) + ' 条\n');

console.log('证据快照：' + new Set(evidenceLinks).size + ' 份' + (missingEvidence.length ? '（缺 ' + missingEvidence.join(', ') + '）' : '（全部存在）'));
console.log('');

if (problems.length) {
  console.log('问题：');
  for (const p of problems) console.log('  - ' + p);
  console.log('\n' + problems.length + ' 项不合格');
  process.exit(1);
}
if (missingEvidence.length) {
  console.log('证据快照缺失：' + missingEvidence.join(', '));
  process.exit(1);
}
console.log('全部条目字段齐全，证据快照齐全');
