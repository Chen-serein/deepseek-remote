// 开机/登录后自动启动 tailnet-proxy（两个监听）：
//   - <tailnet-ip>:8090  给手机/其他 tailnet 设备直连（http）
//   - 127.0.0.1:8090     给 `tailscale serve` 当后端（tailscaled 的后端只认 loopback）
// 逻辑：等 Tailscale 拿到 100.x 地址 → 对每个地址先探测是否已在监听 → 缺哪个起哪个（隐藏窗口）。
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const TS = 'C:\\Program Files\\Tailscale\\tailscale.exe';
const NODE = process.execPath;
const PROXY = path.join(__dirname, 'tailnet-proxy.cjs');
const LOG = path.join(__dirname, 'proxy-autostart.log');
const PORT = 8090;

function log(msg) {
  try {
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\r\n`);
  } catch {}
}

function tailnetIp() {
  try {
    const out = execFileSync(TS, ['ip', '-4'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    const m = out.match(/100\.\d+\.\d+\.\d+/);
    return m ? m[0] : '';
  } catch {
    return '';
  }
}

function alreadyListening(host) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port: PORT });
    const done = (v) => { try { sock.destroy(); } catch {} resolve(v); };
    sock.setTimeout(2000);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.once('timeout', () => done(false));
  });
}

async function ensure(host) {
  if (await alreadyListening(host)) {
    log(`ensure: ${host}:${PORT} 已在监听，跳过`);
    return;
  }
  log(`ensure: 启动 ${host}:${PORT}`);
  const out = fs.openSync(LOG, 'a');
  const child = spawn(NODE, [PROXY, '--listen', `${host}:${PORT}`], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
  log(`ensure: pid ${child.pid}`);
}

(async () => {
  log('boot: 等待 Tailscale 地址');
  for (let i = 0; i < 120; i += 1) {
    const ip = tailnetIp();
    if (ip) {
      await ensure(ip);
      await ensure('127.0.0.1');
      log('boot: 完成');
      return;
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  log('boot: 等不到 Tailscale 地址，放弃');
})();
