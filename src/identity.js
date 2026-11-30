/**
 * identity.js — 跨平台「我是谁」
 *
 * SurfCore 有 self-identity 卡（QQ ⇄ B站 是同一个我）。
 * 我们这边从现成的东西拼一张：人格卡开头 + 平台账号 + 她自己的习惯。
 *
 * 每天重建一次；她自己或主人改人格卡后，下次重建会自动跟上。
 */

import fs from 'node:fs';
import path from 'node:path';

export function buildIdentity({ root, cfg, biliBrief = '' }) {
  const out = [];
  let persona = '';
  try {
    persona = fs.readFileSync(path.join(root, 'roles', '鲸鱼娘.md'), 'utf8');
  } catch {}

  // 人格卡第一节（# 我）就是"我是谁"最直接的说法
  const head = persona.match(/^#\s*我\s*\n([\s\S]*?)(?=\n##\s|\s*$)/);
  if (head?.[1]) out.push(head[1].trim().slice(0, 300));

  // 平台身份
  const qqNick = cfg.identity?.qqNickname || '鱼油';
  const biliName = (biliBrief.match(/我的 B 站账号叫「([^」]+)」/) || [])[1] || '';
  const lines = [`QQ 上的我：${qqNick}`];
  if (biliName) lines.push(`B 站上的我：${biliName}（同一个我，不是两个人）`);
  out.push(lines.join('\n'));

  // 习惯与边界（从简报里挑，不重写）
  const habit = (biliBrief.match(/我的习惯：([^\n]+)/) || [])[1];
  if (habit) out.push(`我的习惯：${habit.trim().slice(0, 160)}`);

  const boundary = (biliBrief.match(/边界：([^\n]+)/) || [])[1];
  if (boundary) out.push(`边界：${boundary.trim().slice(0, 160)}`);

  return out.filter(Boolean).join('\n');
}

export function refreshIdentityFile({ root, cfg, biliBrief, log = console.log }) {
  const text = buildIdentity({ root, cfg, biliBrief });
  if (!text.trim()) return '';
  const p = path.join(root, 'data', 'identity.md');
  try {
    fs.writeFileSync(p, text, 'utf8');
    log(`[identity] 已重建（${text.length} 字）`);
  } catch {}
  return text;
}

export function readIdentityFile(root) {
  try {
    return fs.readFileSync(path.join(root, 'data', 'identity.md'), 'utf8').trim();
  } catch {
    return '';
  }
}
