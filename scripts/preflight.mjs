// scripts/preflight.mjs — 升级/改代码之后的冒烟检查
//
// 为什么需要：上游（DSH）一升级，插件不会崩，而是某块功能静默不工作。
// 崩是幸运的，不报错才是灾难。所以升级后先跑这一遍，把"有没有坏"变成可观测的。
//
// 用法：
//   node scripts/preflight.mjs          # 检查本包与运行环境
//   node scripts/preflight.mjs --quiet  # 只报失败项
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PKG = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const quiet = process.argv.includes('--quiet');
const results = [];

function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: detail || '' });
  } catch (err) {
    results.push({ name, ok: false, detail: err && err.message ? err.message : String(err) });
  }
}

function need(v, msg) { if (!v) throw new Error(msg); }

// 1. 包定义
check('package.json 可解析', () => {
  const p = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
  need(p.name && p.version, '缺 name/version');
  need(p.dsh && p.dsh.bundle && Array.isArray(p.dsh.bundle.patch), '缺 dsh.bundle.patch');
  return `${p.name}@${p.version}，patch ${p.dsh.bundle.patch.length} 份`;
});

// 2. bundle 引用的补丁文件都在
check('bundle 补丁文件齐全', () => {
  const p = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
  const missing = p.dsh.bundle.patch
    .map((f) => path.resolve(PKG, f))
    .filter((f) => !fs.existsSync(f));
  need(missing.length === 0, `缺 ${missing.map((m) => path.basename(m)).join(', ')}（跑过 scripts/install.mjs 吗？）`);
  return p.dsh.bundle.patch.join(', ');
});

// 3. 补丁里引用的 MCP 脚本都在
check('cordis.patch.yml 引用的脚本都在', () => {
  const patch = path.join(PKG, 'cordis.patch.yml');
  if (!fs.existsSync(patch)) throw new Error('没有 cordis.patch.yml（跑 scripts/install.mjs）');
  const text = fs.readFileSync(patch, 'utf8');
  const paths = [...text.matchAll(/- ['"]?([A-Za-z]:\/[^'"]+\.(?:js|mjs|cjs))['"]?/g)].map((m) => m[1]);
  const missing = paths.filter((f) => !fs.existsSync(f));
  need(missing.length === 0, `缺 ${missing.length} 个脚本：${missing.map((m) => path.basename(m)).join(', ')}`);
  if (paths.length === 0) return '极简版（还没生成 MCP 行，正常）';
  return `${paths.length} 个脚本存在`;
});

// 4. 语法
check('源码语法', () => {
  const files = [];
  for (const dir of ['mcp', 'src', 'lib', 'scripts']) {
    const abs = path.join(PKG, dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs)) {
      if (/\.(js|mjs|cjs)$/.test(f)) files.push(path.join(abs, f));
    }
  }
  const bad = [];
  for (const f of files) {
    try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); }
    catch (e) { bad.push(`${path.basename(f)}: ${String(e.stderr || e.message).split('\n')[0]}`); }
  }
  need(bad.length === 0, bad.join(' | '));
  return `${files.length} 个文件通过`;
});

// 5. 配置
check('config.json', () => {
  const cfg = path.join(PKG, 'config.json');
  if (!fs.existsSync(cfg)) return '没有 config.json（用 config.example.json），跳过';
  const d = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  need(d.snowluma && d.snowluma.wsUrl, '缺 snowluma.wsUrl');
  return `snowluma=${d.snowluma.wsUrl}`;
});

// 6. 最近降级事件（写在哪由 paths 决定：数据目录下的 status.jsonl）
check('status.jsonl 降级记录', () => {
  const dataDir = process.env.YUYOU_DATA || path.join(PKG, 'data');
  const f = path.join(dataDir, 'status.jsonl');
  if (!fs.existsSync(f)) return `还没有记录（${f}）`;
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean);
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const bad = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && r.level !== 'ok' && new Date(r.at).getTime() > dayAgo);
  const failed = bad.filter((r) => r.level === 'failed');
  const degraded = bad.filter((r) => r.level === 'degraded');
  // degraded 是"能用但降了一档"，不拦；failed 才拦。
  need(failed.length === 0, `24 小时内 ${failed.length} 条 failed：${failed.slice(-2).map((b) => b.component + ':' + b.detail).join(' | ')}`);
  if (!degraded.length) return '24 小时内无降级';
  const byComp = {};
  for (const d of degraded) byComp[d.component] = (byComp[d.component] || 0) + 1;
  return degraded.length + ' 条 degraded（不拦）：' + Object.entries(byComp).map(([k, v]) => k + '×' + v).join(' ');
});

// 7. 产物账本里 24 小时内有没有失败记录
check('artifacts 失败记录', () => {
  const dataDir = process.env.YUYOU_DATA || path.join(PKG, 'data');
  const f = path.join(dataDir, 'artifacts.jsonl');
  if (!fs.existsSync(f)) return '还没有记录';
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const bad = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && r.ok === false && r.at > dayAgo);
  need(bad.length === 0, `24 小时内 ${bad.length} 次产物失败：` + bad.slice(-2).map((b) => b.component + '：' + b.detail).join(' | '));
  return '24 小时内无产物失败';
});

// 8. 端口（只报状态，不算失败——单机调试时本来就可能没起）
{
  const net = await import('node:net');
  const out = [];
  for (const p of [3000, 3001, 3919, 8765]) {
    const listening = await new Promise((resolve) => {
      const s = net.createConnection({ host: '127.0.0.1', port: p }, () => { s.end(); resolve(true); });
      s.on('error', () => resolve(false));
      setTimeout(() => { try { s.destroy(); } catch {} resolve(false); }, 1200);
    });
    out.push(`${p}${listening ? '✓' : '✗'}`);
  }
  results.push({ name: '端口', ok: true, detail: out.join(' ') });
}

// ── 基线对比：升完要能说出"有没有坏" ────────────────────
const baselineFile = path.join(process.env.YUYOU_DATA || path.join(PKG, 'data'), 'preflight-baseline.json');
const saveMode = process.argv.includes('--save');
let baseline = null;
try { baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8')); } catch {}

if (saveMode) {
  try {
    fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
    fs.writeFileSync(baselineFile, JSON.stringify({
      at: new Date().toISOString(),
      checks: results.map((r) => ({ name: r.name, ok: r.ok, detail: r.detail })),
    }, null, 2), 'utf8');
    console.log(`基线已保存 → ${baselineFile}\n`);
  } catch (e) {
    console.log(`基线保存失败：${e.message}\n`);
  }
} else if (baseline) {
  const prev = new Map(baseline.checks.map((c) => [c.name, c]));
  const changes = [];
  for (const r of results) {
    const p = prev.get(r.name);
    if (!p) { changes.push(`新增检查项：${r.name}`); continue; }
    if (p.ok && !r.ok) changes.push(`转坏：${r.name}（${p.detail} → ${r.detail}）`);
    else if (!p.ok && r.ok) changes.push(`转好：${r.name}`);
  }
  console.log(changes.length ? `与基线（${baseline.at}）相比：\n  ` + changes.join('\n  ') + '\n' : `与基线（${baseline.at}）相比：无变化\n`);
}

// 输出
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  if (quiet && r.ok) continue;
  console.log(`${r.ok ? 'OK  ' : 'FAIL'}  ${r.name.padEnd(26)} ${r.detail}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
