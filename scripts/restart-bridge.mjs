// scripts/restart-bridge.mjs — 优雅重启桥接
//
// 为什么不用 kill：Windows 上 Stop-Process 是 TerminateProcess，
// 不走 TCP 四次挥手，SnowLuma 那边会记一条 read ECONNRESET。
// 正常重启应该让桥接自己先断开 QQ 连接。
//
// 用法：node scripts/restart-bridge.mjs [--port 3919] [--wait 120]
import net from 'node:net';

const argv = process.argv;
const arg = (n, d) => {
  const i = argv.indexOf('--' + n);
  return i > 0 ? argv[i + 1] : d;
};
const PORT = Number(arg('port', 3919));
const WAIT = Number(arg('wait', 120));

function probe() {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port: PORT }, () => { s.end(); resolve(true); });
    s.on('error', () => resolve(false));
    setTimeout(() => { try { s.destroy(); } catch {} resolve(false); }, 800);
  });
}

const up = await probe();
if (!up) {
  console.error(`桥接没在 ${PORT} 上跑，没什么可重启的（看护会自己拉起）`);
  process.exit(0);
}

try {
  const r = await fetch(`http://127.0.0.1:${PORT}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(5000) });
  console.log('已请求退出：' + JSON.stringify(await r.json()));
} catch (e) {
  console.error('请求失败：' + e.message + '（可能是老版本桥接，没有 /shutdown）');
  process.exit(1);
}

// 等它真的退出
const t0 = Date.now();
while (Date.now() - t0 < 20000) {
  if (!(await probe())) break;
  await new Promise((r) => setTimeout(r, 500));
}
console.log('已退出，等看护拉起…');

// 等它回来
const t1 = Date.now();
while (Date.now() - t1 < WAIT * 1000) {
  if (await probe()) {
    console.log(`第 ${Math.round((Date.now() - t1) / 1000)} 秒回来了`);
    process.exit(0);
  }
  await new Promise((r) => setTimeout(r, 2000));
}
console.error(`等了 ${WAIT} 秒还没回来，去看 logs/plugin-supervisor.log`);
process.exit(1);
