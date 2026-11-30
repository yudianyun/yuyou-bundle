// lib/index.js — 桥接与 TTS 的看护
//
// 为什么看护要在插件里：
//   DSH 的网页端口每次启动都变。桥接要连 DSH 的 RPC，地址变了就连不上。
//   插件在 DSH 内部，能问 ctx.get('webServer') 要当前端口——这是从 SurfCore
//   学来的做法（见 NOTICE-SurfCore.md）。
//
// 本文件不写死任何绝对路径：包目录由 import.meta.url 推出来。

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ENTRY = path.join(PKG, 'src', 'index.js');
const LOG = path.join(PKG, 'logs', 'plugin-supervisor.log');
const NODE = process.execPath;          // DSH 自带的 node 就够用
const API = process.env.YUYOU_API || 'http://127.0.0.1:3919';

let timer = null;
let lastUrl = '';
let adopted = false;
let portSource = '';

function log(text) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${text}\n`, 'utf8');
  } catch {}
}

async function bridgeAlive() {
  try {
    const res = await fetch(`${API}/state?key=private:1`, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ttsAlive() {
  try {
    const res = await fetch('http://127.0.0.1:8765/health', { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return false;
    const d = await res.json();
    return Boolean(d?.ok);
  } catch {
    return false;
  }
}

function detectPortFromProcesses() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      `$pids = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
       if (-not $pids) { exit 0 }
       Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
         Where-Object { $pids -contains $_.OwningProcess } |
         ForEach-Object { $_.LocalPort }`,
    ], { encoding: 'utf8', timeout: 12000 });
    const ports = String(out).split(/\s+/).map(Number).filter((n) => n > 1024 && n < 65536);
    return ports.length ? Math.max(...ports) : 0;
  } catch {
    return 0;
  }
}

function portOf(ctx) {
  for (const svc of ['webServer', 'webserver', 'httpServer']) {
    try {
      const ws = ctx.get(svc);
      if (ws?.port) { portSource = `ctx.${svc}`; return Number(ws.port); }
    } catch {}
  }
  const envUrl = String(process.env.DSH_WEB_URL || '').trim();
  if (envUrl) {
    try { portSource = 'env DSH_WEB_URL'; return Number(new URL(envUrl).port); } catch {}
  }
  const envPort = Number(process.env.DSH_WEB_PORT || '');
  if (envPort > 0) { portSource = 'env DSH_WEB_PORT'; return envPort; }
  const p = detectPortFromProcesses();
  if (p) { portSource = '进程兜底'; return p; }
  return 0;
}

function spawnBridge(url) {
  try {
    const env = { ...process.env, DSH_WEB_URL: url };
    delete env.YUYOU_SEND;
    const child = spawn(NODE, [ENTRY], {
      cwd: PKG, env, detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    log(`拉起桥接 pid=${child.pid ?? '?'} DSH=${url}（端口来自 ${portSource}）`);
  } catch (e) {
    log(`拉起失败：${e?.message ?? e}`);
  }
}

function killBridges() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
         Where-Object { $_.CommandLine -match 'src\\\\index\\.js' -and $_.CommandLine -match 'yuyou' } |
         ForEach-Object { $_.ProcessId }`,
    ], { encoding: 'utf8', timeout: 12000 });
    for (const line of String(out).split(/\s+/)) {
      const pid = Number(line);
      if (pid > 0) { try { process.kill(pid, 'SIGTERM'); log(`停掉旧桥接 pid=${pid}`); } catch {} }
    }
  } catch (e) {
    log(`停止失败：${e?.message ?? e}`);
  }
}

export const name = 'yuyou-bundle';

export function apply(ctx) {
  let tickCount = 0;

  const tick = async () => {
    tickCount += 1;
    const port = portOf(ctx);
    const url = port ? `http://127.0.0.1:${port}` : '';
    const alive = await bridgeAlive();

    if (url) {
      if (!adopted) {
        adopted = true;
        lastUrl = url;
        if (alive) {
          log(`接管：换成本轮 DSH（${url}）`);
          killBridges();
          await new Promise((r) => setTimeout(r, 1800));
        }
        spawnBridge(url);
      } else if (lastUrl && url !== lastUrl) {
        log(`DSH 地址变了（${lastUrl} → ${url}），重启桥接`);
        killBridges();
        await new Promise((r) => setTimeout(r, 1800));
        spawnBridge(url);
        lastUrl = url;
      } else if (!alive) {
        log('桥接不在，拉起');
        spawnBridge(url);
      }
    } else if (tickCount <= 3) {
      log(`还拿不到 DSH 端口（第 ${tickCount} 次）`);
    }

    if (!(await ttsAlive())) {
      log('TTS 不在，拉起');
      try {
        const child = spawn(NODE, [path.join(PKG, 'mcp', 'tts-voxd.cjs')], {
          cwd: path.join(PKG, 'mcp'),
          env: process.env,
          detached: true, stdio: 'ignore', windowsHide: true,
        });
        child.unref();
      } catch (e) {
        log(`TTS 拉起失败：${e?.message ?? e}`);
      }
    }
  };

  log(`插件加载，包目录=${PKG}`);
  void tick();
  timer = setInterval(() => { void tick(); }, 60_000);
  timer.unref?.();
  return () => { if (timer) clearInterval(timer); };
}
