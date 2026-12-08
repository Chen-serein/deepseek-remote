#!/usr/bin/env node
/**
 * tailnet-proxy — 只暴露在 Tailscale 私网里的 DSH Web 反向代理。
 *
 * 为什么需要它：DSH 桌面端只监听 127.0.0.1:19387，并用「Host 必须是 loopback」
 * 的信任栅栏 + 绑定 authority 的签名 cookie 来防 DNS rebinding。手机从
 * 100.x.y.z 进来时 Host 不是 loopback，会被直接 403。
 *
 * 本代理在 tailnet 网卡上监听，把每个请求改写成「从本机 loopback 发出」的样子：
 *   Host    -> 127.0.0.1:19387
 *   Origin  -> http://127.0.0.1:19387
 *   Cookie  -> 用 ~/.dsh/.credentials.yaml 里的 browser-session secret 现场
 *              签发一枚 127.0.0.1:19387 的 dsh-auth-* cookie
 * 于是 DSH 侧零改动、无需重启、可随时停掉。
 *
 * 用法：
 *   node tailnet-proxy.cjs                         # 自动探测 tailscale IP，端口 8090
 *   node tailnet-proxy.cjs --listen 127.0.0.1:8090 # 本机自测
 *   node tailnet-proxy.cjs --listen 100.64.0.5:8090 --target 127.0.0.1:19387
 */
'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');

// ---------------------------------------------------------------- 参数
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[(i += 1)] : 'true';
      out[key] = val;
    } else {
      out._.push(a);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const CREDENTIALS = path.resolve(args.secret || path.join(DSH_HOME, '.credentials.yaml'));
const TARGET = args.target || '127.0.0.1:19387';
const LISTEN_PORT = String(args.port || '8090');
const DEBUG = args.debug === 'true' || process.env.TAILNET_PROXY_DEBUG === '1';
const COOKIE_AUTHORITY = TARGET; // 改写后的 Host，也是 cookie 的 audience
const TTL_MS = 24 * 60 * 60 * 1000; // 每请求重新签发，1 天窗口足够

function splitHostPort(value) {
  const idx = value.lastIndexOf(':');
  if (idx === -1) return [value, 80];
  return [value.slice(0, idx), Number(value.slice(idx + 1))];
}
const [TARGET_HOST, TARGET_PORT] = splitHostPort(TARGET);

// ---------------------------------------------------------------- secret
/** 从 credentials YAML 里精确取出 browser-session 的 secret（base64url, 32 bytes）。 */
function readSecret() {
  const lines = fs.readFileSync(CREDENTIALS, 'utf8').split(/\r?\n/u);
  const header = lines.findIndex((line) => /^ {2}client-connection\/browser-session:\s*$/u.test(line));
  if (header === -1) throw new Error(`credentials: 找不到 client-connection/browser-session 记录（${CREDENTIALS}）`);
  const block = [];
  for (let i = header + 1; i < lines.length; i += 1) {
    // 记录之间的分隔：缩进回到 2 空格的顶层键，或 refs: 段
    if (/^ {0,2}\S/u.test(lines[i]) && lines[i].trim() !== '') break;
    block.push(lines[i]);
  }
  const m = /^\s*secret:\s*(\S+)\s*$/mu.exec(block.join('\n'));
  if (!m) throw new Error('credentials: browser-session 记录里没有 secret 字段');
  const raw = Buffer.from(m[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  if (raw.byteLength !== 32) throw new Error(`credentials: secret 长度异常（${raw.byteLength} 字节，应为 32）`);
  return raw;
}

let cachedSecret = null;
let cachedMtime = 0;
function currentSecret() {
  const st = fs.statSync(CREDENTIALS);
  if (cachedSecret === null || st.mtimeMs !== cachedMtime) {
    cachedSecret = readSecret();
    cachedMtime = st.mtimeMs;
    log(`已载入 cookie 签名密钥（mtime ${new Date(st.mtimeMs).toISOString()}）`);
  }
  return cachedSecret;
}

// ---------------------------------------------------------------- cookie
const b64url = (buf) => Buffer.from(buf).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');

// ---------------------------------------------------------------- 配对鉴权
// 手机第一次访问要输入 6 位配对码，通过后拿到一枚 30 天的签名 cookie。
// 目的：即使有人进了 tailnet（设备丢失、误加设备、共享节点），也进不来。
const PAIR_FILE = path.resolve(args['pair-file'] || path.join(__dirname, 'pairing.json'));
const PAIR_COOKIE = 'dsh-mobile-pair';
const PAIR_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PAIR_MAX_TRIES = 8;
const PAIR_WINDOW_MS = 5 * 60 * 1000;

function savePairState(state) {
  try {
    fs.mkdirSync(path.dirname(PAIR_FILE), { recursive: true });
    fs.writeFileSync(PAIR_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  } catch (error) {
    log(`警告：配对状态写入失败（${error.message}），重启后手机会被要求重新配对`);
  }
}

function loadPairState() {
  try {
    const raw = JSON.parse(fs.readFileSync(PAIR_FILE, 'utf8'));
    if (typeof raw.secret === 'string' && raw.secret.length >= 32) return raw;
  } catch {
    /* 首次运行 */
  }
  const state = { secret: b64url(crypto.randomBytes(32)), createdAt: Date.now() };
  savePairState(state);
  return state;
}

const pairState = loadPairState();

/** 配对码由 secret + 版本号确定性推导：多进程、重启都是同一个码，不会互相覆盖。 */
function codeFor(state) {
  const version = Number(state.codeVersion || 0);
  const digest = crypto.createHmac('sha256', state.secret).update(`code:${version}`).digest();
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

/** 换码 = 版本号 +1（已配对的设备的 cookie 不受影响）。 */
function newPairCode(state) {
  state.codeVersion = Number(state.codeVersion || 0) + 1;
  state.codeChangedAt = Date.now();
  savePairState(state);
  return codeFor(state);
}

function signPair(expiresAt) {
  return b64url(crypto.createHmac('sha256', pairState.secret).update(`v1.${expiresAt}`).digest());
}

function pairCookieHeader() {
  const expiresAt = Date.now() + PAIR_TTL_MS;
  return `${PAIR_COOKIE}=v1.${expiresAt}.${signPair(expiresAt)}; Path=/; Max-Age=${Math.floor(PAIR_TTL_MS / 1000)}; HttpOnly; SameSite=Lax`;
}

function isPaired(cookieHeader) {
  if (typeof cookieHeader !== 'string') return false;
  const m = /(?:^|;\s*)dsh-mobile-pair=v1\.(\d+)\.([A-Za-z0-9_-]+)/u.exec(cookieHeader);
  if (!m) return false;
  const expiresAt = Number(m[1]);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;
  const want = Buffer.from(signPair(expiresAt));
  const got = Buffer.from(m[2]);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const pairTries = new Map();

function pairBlocked(ip) {
  const entry = pairTries.get(ip);
  if (!entry) return false;
  if (entry.resetAt < Date.now()) {
    pairTries.delete(ip);
    return false;
  }
  return entry.count >= PAIR_MAX_TRIES;
}

function notePairFailure(ip) {
  const now = Date.now();
  const entry = pairTries.get(ip);
  if (!entry || entry.resetAt < now) {
    pairTries.set(ip, { count: 1, resetAt: now + PAIR_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function pairPage(error) {
  const expired = pairState.codeChangedAt && Date.now() - pairState.codeChangedAt > 60_000
    ? Math.max(1, Math.round((Date.now() - pairState.codeChangedAt) / 60000))
    : null;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>配对 · DSH</title><style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#101018;color:#e8e8f0;font:16px/1.5 -apple-system,"Segoe UI",system-ui,sans-serif;
    padding:24px calc(24px + env(safe-area-inset-right)) 24px calc(24px + env(safe-area-inset-left))}
  .card{width:100%;max-width:420px;background:#181820;border:1px solid #2a2a36;border-radius:20px;padding:28px 22px}
  h1{font-size:20px;margin:0 0 6px}
  p{margin:0 0 18px;color:#9a9aad;font-size:14px}
  input{width:100%;padding:16px;border-radius:14px;border:1px solid #33333f;background:#0e0e14;
    color:#fff;font-size:28px;letter-spacing:.42em;text-align:center;outline:none}
  input:focus{border-color:#6b6bff}
  button{width:100%;margin-top:14px;padding:15px;border:0;border-radius:14px;background:#6b6bff;
    color:#fff;font-size:16px;font-weight:600}
  .err{margin:0 0 14px;padding:10px 12px;border-radius:10px;background:#3a1a1f;color:#ff9aa5;font-size:14px}
  .hint{margin-top:16px;font-size:13px;color:#7c7c8f}
  code{background:#0e0e14;padding:2px 6px;border-radius:6px;font-size:12px}
</style></head><body><div class="card">
  <h1>配对新设备</h1>
  <p>输入电脑上显示的 6 位配对码。配对一次，30 天内不用再输。</p>
  ${error ? `<div class="err">${error}</div>` : ''}
  <form method="POST" action="/__pair">
    <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6"
           pattern="[0-9]{6}" placeholder="000000" required autofocus>
    <button type="submit">配对</button>
  </form>
  <div class="hint">配对码显示在电脑上运行代理的控制台输出里${expired === null ? '' : `（本次启动已运行 ${expired} 分钟）`}。<br>
  想换新码：在电脑上重启代理，或运行 <code>node tailnet-proxy.cjs --new-code</code></div>
</div></body></html>`;
}

function sendPairPage(res, status, error) {
  const body = pairPage(error);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function servePairForm(req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    // 支持 /__pair?code=123456：手机上打开这个链接即可直接配对，不用手输
    const query = new URL(req.url, 'http://placeholder').searchParams;
    const direct = String(query.get('code') || '').replace(/\D/gu, '');
    if (direct.length === 6) {
      const ip = String(req.socket.remoteAddress || 'unknown');
      if (pairBlocked(ip)) {
        sendPairPage(res, 429, '尝试次数太多，等 5 分钟再试。');
        return;
      }
      if (direct === codeFor(pairState)) {
        log(`配对成功（链接）：${ip}`);
        pairTries.delete(ip);
        res.writeHead(303, { location: '/', 'set-cookie': pairCookieHeader(), 'cache-control': 'no-store' });
        res.end();
        return;
      }
      notePairFailure(ip);
    }
    sendPairPage(res, 200);
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'GET, POST', 'content-type': 'text/plain; charset=utf-8' });
    res.end('method not allowed\n');
    return;
  }
  const ip = String(req.socket.remoteAddress || 'unknown');
  if (pairBlocked(ip)) {
    sendPairPage(res, 429, '尝试次数太多，等 5 分钟再试。');
    return;
  }
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > 4096) {
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const params = new URLSearchParams(body);
    const code = String(params.get('code') || '').replace(/\D/gu, '');
    if (code.length === 6 && code === codeFor(pairState)) {
      log(`配对成功：${ip}`);
      pairTries.delete(ip);
      res.writeHead(303, { location: '/', 'set-cookie': pairCookieHeader(), 'cache-control': 'no-store' });
      res.end();
      return;
    }
    notePairFailure(ip);
    log(`配对失败：${ip}`);
    sendPairPage(res, 401, '配对码不对，再看看电脑上的 6 位数字。');
  });
}

/** 未配对时的兜底响应：浏览器给配对页，API 客户端给 401。 */
function denyUnpaired(req, res) {
  const accept = String(req.headers.accept || '');
  if (accept.includes('text/html')) {
    sendPairPage(res, 200);
    return;
  }
  res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: 'unpaired', hint: 'open this address in a browser and enter the 6-digit pair code' }));
}

/** 与 dsh-client-connection 的 browser-auth 完全一致的 cookie 编码。 */
function mintCookie(secret) {
  const authority = COOKIE_AUTHORITY;
  const name = 'dsh-auth-' + b64url(crypto.createHash('sha256').update(authority).digest());
  const issuedAt = Date.now();
  const payload = { version: 1, authority, issuedAt, expiresAt: issuedAt + TTL_MS };
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = crypto.createHmac('sha256', secret).update(body).digest();
  return { name, header: `${name}=v1.${body}.${b64url(sig)}` };
}

/** 去掉客户端自带的 dsh-auth-*（可能已过期/属于别的 authority），换成我们签的。 */
function rewriteCookie(original, minted) {
  const kept = [];
  if (typeof original === 'string' && original.length > 0) {
    for (const segment of original.split(';')) {
      const eq = segment.indexOf('=');
      const key = (eq === -1 ? segment : segment.slice(0, eq)).trim();
      if (key === '' || key.startsWith('dsh-auth-')) continue;
      kept.push(segment.trim());
    }
  }
  kept.push(minted.header);
  return kept.join('; ');
}

/** 把一串头改写成 loopback 身份（返回普通对象，Node 的 http.request 不接受扁平数组）。 */
function rewriteHeaders(rawHeaders) {
  const minted = mintCookie(currentSecret());
  const out = {};
  let sawOrigin = false;
  let clientCookie;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    const lower = name.toLowerCase();
    if (lower === 'host') {
      out[lower] = COOKIE_AUTHORITY;
    } else if (lower === 'origin') {
      sawOrigin = true;
      out[lower] = `http://${COOKIE_AUTHORITY}`;
    } else if (lower === 'referer') {
      out[lower] = String(value).replace(/^https?:\/\/[^/]+/u, `http://${COOKIE_AUTHORITY}`);
    } else if (lower === 'cookie') {
      clientCookie = value;
    } else if (lower === 'connection' || lower === 'proxy-connection' || lower === 'keep-alive' || lower === 'upgrade' || lower === 'te' || lower === 'transfer-encoding') {
      // 连接级 / 分帧头交给 Node 自己管
      continue;
    } else {
      out[lower] = value;
    }
  }
  out.host = COOKIE_AUTHORITY;
  out.cookie = rewriteCookie(clientCookie, minted);
  if (!sawOrigin) {
    // 非浏览器客户端可能不带 Origin；补一个同源的，栅栏要求两者一致
    out.origin = `http://${COOKIE_AUTHORITY}`;
  }
  return out;
}
/** 把改写后的头对象摊平成 raw 形式，供 upgrade 的裸 TCP 请求用。 */
function toRawList(headers) {
  const list = [];
  for (const [name, value] of Object.entries(headers)) list.push(`${name}: ${value}`);
  return list;
}

/** 从 rawHeaders 里取一个头（大小写不敏感）。 */
function headerOf(rawHeaders, wanted) {
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === wanted) return rawHeaders[i + 1];
  }
  return undefined;
}

// ---------------------------------------------------------------- server
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  process.stdout.write(line + '\n');
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });

// ---------------------------------------------------------------- 手机端适配注入
// 只在代理这一层给 HTML 追加一段 CSS/JS，DSH 本体零改动；桌面走 127.0.0.1:19387 不受影响。
const MOBILE_DIR = path.join(__dirname, 'mobile');
const MOBILE_ASSETS = {
  '/__dsh-mobile/mobile.css': ['mobile.css', 'text/css; charset=utf-8'],
  '/__dsh-mobile/mobile.js': ['mobile.js', 'text/javascript; charset=utf-8'],
};
const MOBILE_INJECT =
  '<link rel="stylesheet" href="/__dsh-mobile/mobile.css">' +
  '<script src="/__dsh-mobile/mobile.js" defer></script>';

function serveMobileAsset(res, assetPath) {
  const [file, type] = MOBILE_ASSETS[assetPath];
  fs.readFile(path.join(MOBILE_DIR, file), (error, data) => {
    if (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`tailnet-proxy: missing ${file}\n`);
      return;
    }
    res.writeHead(200, {
      'content-type': type,
      'content-length': String(data.length),
      'cache-control': 'no-store',
    });
    res.end(data);
  });
}

function injectMobileTag(proxyRes, res, req) {
  const contentType = String(headerOf(proxyRes.rawHeaders, 'content-type') || '');
  const encoding = String(headerOf(proxyRes.rawHeaders, 'content-encoding') || '').toLowerCase();
  const isHtml = /text\/html/i.test(contentType) && req.method !== 'HEAD';
  const plainPipe = () => {
    if (!res.headersSent) res.writeHead(proxyRes.statusCode || 502, proxyRes.rawHeaders);
    res.end();
  };
  if (!isHtml) {
    res.writeHead(proxyRes.statusCode || 502, proxyRes.rawHeaders);
    proxyRes.pipe(res);
    return;
  }
  const chunks = [];
  proxyRes.on('data', (chunk) => chunks.push(chunk));
  proxyRes.on('end', () => {
    let raw = Buffer.concat(chunks);
    try {
      if (encoding === 'gzip') raw = zlib.gunzipSync(raw);
      else if (encoding === 'deflate') raw = zlib.inflateSync(raw);
      else if (encoding === 'br') raw = zlib.brotliDecompressSync(raw);
      else if (encoding) throw new Error(`unsupported content-encoding ${encoding}`);
    } catch (error) {
      // 解不开就原样回传（保留原来的 content-encoding，交给浏览器解）
      if (DEBUG) log(`inject skip (${error.message}) ${req.url}`);
      res.writeHead(proxyRes.statusCode || 502, proxyRes.rawHeaders);
      res.end(raw);
      return;
    }
    let body = raw.toString('utf8');
    if (body.includes('</head>')) body = body.replace('</head>', `${MOBILE_INJECT}</head>`);
    const out = Buffer.from(body, 'utf8');
    const headers = [];
    for (let i = 0; i < proxyRes.rawHeaders.length; i += 2) {
      const name = proxyRes.rawHeaders[i].toLowerCase();
      if (name === 'content-length' || name === 'transfer-encoding' || name === 'content-encoding') continue;
      headers.push(proxyRes.rawHeaders[i], proxyRes.rawHeaders[i + 1]);
    }
    headers.push('content-length', String(out.length));
    res.writeHead(proxyRes.statusCode || 502, headers);
    res.end(out);
  });
  proxyRes.on('error', plainPipe);
}

const server = http.createServer((req, res) => {
  const assetPath = req.url.split('?')[0];
  if (assetPath === '/__pair') {
    servePairForm(req, res);
    return;
  }
  if (assetPath === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, paired: isPaired(headerOf(req.rawHeaders, 'cookie')) }));
    return;
  }
  if (!isPaired(headerOf(req.rawHeaders, 'cookie'))) {
    denyUnpaired(req, res);
    return;
  }
  if (MOBILE_ASSETS[assetPath]) {
    serveMobileAsset(res, assetPath);
    return;
  }
  let headers;
  try {
    headers = rewriteHeaders(req.rawHeaders);
  } catch (error) {
    log(`拒绝请求：${error.message}`);
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`tailnet-proxy: cannot sign DSH cookie: ${error.message}\n`);
    return;
  }
  if (DEBUG) log(`-> ${req.method} ${req.url} host=${headers.host} cookie=${String(headers.cookie).slice(0, 30)}...`);

  const proxyReq = http.request({
    host: TARGET_HOST,
    port: TARGET_PORT,
    method: req.method,
    path: req.url,
    headers,
    agent,
  });

  proxyReq.on('response', (proxyRes) => {
    if (DEBUG) log(`<- ${proxyRes.statusCode} ${req.method} ${req.url}`);
    injectMobileTag(proxyRes, res, req);
  });
  proxyReq.on('error', (error) => {
    log(`${req.method} ${req.url} -> upstream error: ${error.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`tailnet-proxy: upstream ${TARGET} unreachable (${error.code || error.message})\n`);
    } else {
      res.destroy();
    }
  });
  res.on('close', () => proxyReq.destroy());
  req.pipe(proxyReq);
});

// WebSocket / SSE 升级：原始 TCP 转发，但请求头同样改写
server.on('upgrade', (req, socket, head) => {
  if (!isPaired(headerOf(req.rawHeaders, 'cookie'))) {
    log(`拒绝未配对的 upgrade: ${req.url}`);
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  let headers;
  try {
    headers = rewriteHeaders(req.rawHeaders);
  } catch (error) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    return;
  }

  const upstream = net.connect({ host: TARGET_HOST, port: TARGET_PORT });
  upstream.on('connect', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const line of toRawList(headers)) lines.push(line);
    // 保留客户端要求的协议升级头
    const upgrade = headerOf(req.rawHeaders, 'upgrade');
    const connection = headerOf(req.rawHeaders, 'connection');
    if (upgrade) lines.push(`Upgrade: ${upgrade}`);
    lines.push(`Connection: ${connection || 'Upgrade'}`);
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length > 0) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', (error) => {
    log(`upgrade ${req.url} -> upstream error: ${error.message}`);
    socket.destroy();
  });
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.timeout = 0;
server.keepAliveTimeout = 65_000;

// ---------------------------------------------------------------- listen
/** 通过 tailscale CLI 探测本机的 100.x IPv4；拿不到就用网卡枚举兜底。 */
function detectTailnetIp() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
    'tailscale',
  ];
  for (const exe of candidates) {
    try {
      const out = execFileSync(exe, ['ip', '-4'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      const ip = out.split(/\r?\n/u).map((l) => l.trim()).find((l) => /^100\.\d+\.\d+\.\d+$/u.test(l));
      if (ip) return ip;
    } catch {
      /* CLI 不可用（常见：非管理员、管道被沙箱挡住），走网卡枚举 */
    }
  }
  const interfaces = os.networkInterfaces();
  // 优先看名字里带 tailscale 的网卡
  for (const [name, list] of Object.entries(interfaces)) {
    if (!/tailscale/iu.test(name)) continue;
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  // 再看 100.64.0.0/10（Tailscale 的 CGNAT 段）
  for (const list of Object.values(interfaces)) {
    for (const info of list || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const [a, b] = info.address.split('.').map(Number);
      if (a === 100 && b >= 64 && b <= 127) return info.address;
    }
  }
  return null;
}

function listenAddress() {
  if (args.listen && args.listen !== 'true') return args.listen;
  const ip = detectTailnetIp();
  if (ip) return `${ip}:${LISTEN_PORT}`;
  log('警告：没探测到 Tailscale IP，暂时只听 loopback（安装并登录 Tailscale 后重启本代理即可自动切换）');
  return `127.0.0.1:${LISTEN_PORT}`;
}

const [bindHost, bindPort] = splitHostPort(listenAddress());
const isBroadcast = bindHost === '0.0.0.0';

if (args['show-code'] === 'true') {
  process.stdout.write(`配对码: ${codeFor(pairState)}\n`);
  process.exit(0);
}

if (args['new-code'] === 'true') {
  process.stdout.write(`新配对码: ${newPairCode(pairState)}\n`);
  process.exit(0);
}

server.listen(bindPort, bindHost, () => {
  const code = codeFor(pairState);
  log(`tailnet-proxy 已启动: http://${bindHost}:${bindPort}/ -> http://${TARGET}/`);
  if (isBroadcast) log('注意：绑定的是 0.0.0.0，等于对整个局域网开放，不建议在校园网里这样做');
  log(`手机访问地址: http://${bindHost}:${bindPort}/`);
  log(`配对码: ${code}  （首次访问要输入；30 天内免输。换码：--new-code）`);
  // 纯 ASCII 再打一遍：控制台编码不是 UTF-8 时中文会变乱码，但这行永远可读
  log(`PAIR CODE: ${code}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log(`收到 ${signal}，退出`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
