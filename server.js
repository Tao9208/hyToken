/* ==========================================================================
   混元ToKen监控平台 · 单端口服务
   1) 静态托管前端（index.html / styles.css / js/*）
   2) /api/proxy 同源转发 —— 解决浏览器直连第三方 API 的跨域限制
   监听 $PORT，绑定 0.0.0.0，无第三方依赖。
   ========================================================================== */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const UPSTREAM_TIMEOUT = 12000;      // 上游超时
const MAX_BODY = 1024 * 1024;        // 上游响应上限 1MB
const MAX_REDIRECTS = 3;

/* ---------- 本地用户系统（无第三方依赖） ----------
   账号与配置存服务端文件，避免拿到链接的人修改配置。
   可用 TOKEY_DATA_DIR 把数据放到部署目录之外，防止重新部署时被覆盖。 */
const DATA_DIR = process.env.TOKEY_DATA_DIR || path.join(ROOT, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const CONFIG_DIR = path.join(DATA_DIR, 'configs');
const SESSION_TTL = 7 * 24 * 3600 * 1000;   // 7 天
const SESSION_COOKIE = 'tokey_session';
const sessions = new Map();   // token -> { uid, username, expires }
try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); } catch (e) { console.warn('[tokey] 数据目录创建失败', e.message); }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

/* ---------- SSRF 防护：只允许公网 http(s) 主机 ---------- */
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '::' || h === '0.0.0.0') return true;
  // IPv6 唯一本地 / 链路本地
  if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true;
  // IPv4 映射的 IPv6
  const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateHost(mapped[1]);
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    if (a > 255 || b > 255) return true;
    if (a === 10) return true;                       // 10.0.0.0/8
    if (a === 127) return true;                      // 回环
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;         // 链路本地 / 云元数据
    if (a === 172 && b >= 16 && b <= 31) return true;// 172.16.0.0/12
    if (a === 192 && b === 168) return true;         // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
    if (a >= 224) return true;                       // 组播与保留
    return false;
  }
  // 内网常见后缀（保守拦截）
  if (/\.(internal|local|lan|intranet|corp|home\.arpa)$/.test(h)) return true;
  return false;
}

/* ---------- 上游请求（跟随有限次重定向，逐跳复检 SSRF） ---------- */
function fetchUpstream(target, headers, redirectsLeft) {
  return new Promise(function (resolve, reject) {
    let u;
    try { u = new URL(target); } catch (e) { return reject(new Error('URL 解析失败')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return reject(new Error('仅支持 http/https 协议'));
    }
    if (isPrivateHost(u.hostname)) {
      return reject(new Error('目标主机为内网或保留地址，已拒绝转发'));
    }

    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: Object.assign({ 'User-Agent': 'tokey-monitor/1.0', 'Accept': '*/*' }, headers),
      timeout: UPSTREAM_TIMEOUT
    }, function (res) {
      const status = res.statusCode || 0;
      const loc = res.headers.location;
      if (status >= 300 && status < 400 && loc && redirectsLeft > 0) {
        res.resume();
        let next;
        try { next = new URL(loc, u).toString(); } catch (e) { return reject(new Error('重定向地址无效')); }
        return resolve(fetchUpstream(next, headers, redirectsLeft - 1));
      }
      const chunks = [];
      let size = 0;
      let aborted = false;
      res.on('data', function (c) {
        size += c.length;
        if (size > MAX_BODY) {
          aborted = true;
          req.destroy(new Error('上游响应超过 1MB 上限'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', function () {
        if (aborted) return;
        resolve({
          status: status,
          statusText: res.statusMessage || '',
          contentType: res.headers['content-type'] || '',
          retryAfter: res.headers['retry-after'] || '',
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
      res.on('error', reject);
    });

    req.on('timeout', function () { req.destroy(new Error('上游响应超时（' + UPSTREAM_TIMEOUT + 'ms）')); });
    req.on('error', function (err) { reject(err); });
    req.end();
  });
}

/* ---------- /api/proxy ---------- */
function handleProxy(req, res, parsed) {
  const target = parsed.searchParams.get('url');
  if (!target) return sendJSON(res, 400, { ok: false, error: '缺少 url 参数' });

  // 只转发白名单请求头，避免把浏览器的 Cookie / 主机头带出去
  const headers = {};
  const raw = req.headers['x-tokey-headers'];
  if (raw) {
    let parsedHeaders = null;
    try { parsedHeaders = JSON.parse(raw); } catch (e) { parsedHeaders = null; }
    if (parsedHeaders && typeof parsedHeaders === 'object') {
      const ALLOW = /^(authorization|x-[a-z0-9-]+|content-type|accept|api-key|openai-[a-z0-9-]+|anthropic-[a-z0-9-]+)$/i;
      Object.keys(parsedHeaders).forEach(function (k) {
        if (!ALLOW.test(k)) return;
        const v = parsedHeaders[k];
        if (typeof v === 'string' && v.length <= 4096) headers[k] = v;
      });
    }
  }

  const t0 = Date.now();
  fetchUpstream(target, headers, MAX_REDIRECTS).then(function (r) {
    sendJSON(res, 200, {
      ok: true,
      status: r.status,
      statusText: r.statusText,
      contentType: r.contentType,
      retryAfter: r.retryAfter,
      body: r.body,
      latency: Date.now() - t0
    });
  }).catch(function (err) {
    // 上游不可达也返回 200 + ok:false，让前端能区分「代理失败」与「平台返回错误」
    sendJSON(res, 200, {
      ok: false,
      error: (err && err.message) || '上游请求失败',
      latency: Date.now() - t0
    });
  });
}

function sendJSON(res, code, obj, headers) {
  const payload = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload)
  }, headers || {}));
  res.end(payload);
}

/* ---------- 用户 / 会话 / 配置存储 ---------- */
function readUsers() {
  try { const j = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); return Array.isArray(j) ? j : []; }
  catch (e) { return []; }
}
function writeUsers(list) { fs.writeFileSync(USERS_FILE, JSON.stringify(list, null, 2), { mode: 0o600 }); }
function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 64).toString('hex'); }
function verifyPw(pw, salt, hash) {
  try {
    const a = Buffer.from(hashPw(pw, salt), 'hex'), b = Buffer.from(hash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}
function newToken() { return crypto.randomBytes(32).toString('hex'); }
function setSession(res, uid, username) {
  const token = newToken();
  sessions.set(token, { uid: uid, username: username, expires: Date.now() + SESSION_TTL });
  const now = Date.now();
  Array.from(sessions.keys()).forEach(function (k) { if (sessions.get(k).expires < now) sessions.delete(k); });
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=' + token +
    '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + Math.floor(SESSION_TTL / 1000));
}
function sessionOf(req) {
  const raw = req.headers.cookie || '';
  const m = raw.match(new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([^;]+)'));
  if (!m) return null;
  const s = sessions.get(m[1]);
  if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(m[1]); return null; }
  return s;
}
function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0; const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size > 65536) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}
function configFile(uid) { return path.join(CONFIG_DIR, String(uid).replace(/[^a-zA-Z0-9_-]/g, '') + '.json'); }
function readConfig(uid) { try { return JSON.parse(fs.readFileSync(configFile(uid), 'utf8')); } catch (e) { return null; } }
function writeConfig(uid, cfg) { fs.writeFileSync(configFile(uid), JSON.stringify(cfg), { mode: 0o600 }); }

function handleAuth(req, res, pathname) {
  if (pathname === '/api/auth/me' && req.method === 'GET') {
    const s = sessionOf(req);
    return sendJSON(res, 200, { ok: true, authenticated: !!s, username: s ? s.username : null });
  }
  if (pathname === '/api/auth/register' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      const username = String(b.username || '').trim();
      const password = String(b.password || '');
      if (!/^[a-zA-Z0-9_\u4e00-\u9fa5-]{3,32}$/.test(username)) throw new Error('用户名需 3-32 位（字母、数字、下划线、中文或连字符）');
      if (password.length < 8) throw new Error('密码至少 8 位');
      const users = readUsers();
      if (users.some(function (u) { return u.username.toLowerCase() === username.toLowerCase(); })) throw new Error('用户名已存在');
      const uid = crypto.randomUUID ? crypto.randomUUID() : newToken();
      const salt = crypto.randomBytes(16).toString('hex');
      users.push({ uid: uid, username: username, salt: salt, hash: hashPw(password, salt), createdAt: Date.now() });
      writeUsers(users);
      setSession(res, uid, username);
      sendJSON(res, 200, { ok: true, username: username });
    }).catch(function (e) { sendJSON(res, 400, { ok: false, error: e.message }); });
  }
  if (pathname === '/api/auth/login' && req.method === 'POST') {
    return readBody(req).then(function (b) {
      const username = String(b.username || '').trim();
      const password = String(b.password || '');
      const u = readUsers().find(function (x) { return x.username.toLowerCase() === username.toLowerCase(); });
      if (!u || !verifyPw(password, u.salt, u.hash)) throw new Error('用户名或密码错误');
      setSession(res, u.uid, u.username);
      sendJSON(res, 200, { ok: true, username: u.username });
    }).catch(function (e) { sendJSON(res, 401, { ok: false, error: e.message }); });
  }
  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    const raw = req.headers.cookie || '';
    const m = raw.match(new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([^;]+)'));
    if (m) sessions.delete(m[1]);
    res.setHeader('Set-Cookie', SESSION_COOKIE + '=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return sendJSON(res, 200, { ok: true });
  }
  if (pathname === '/api/config') {
    const s = sessionOf(req);
    if (!s) return sendJSON(res, 401, { ok: false, error: '请先登录' });
    if (req.method === 'GET') return sendJSON(res, 200, { ok: true, config: readConfig(s.uid) || {} });
    if (req.method === 'PUT') {
      return readBody(req).then(function (b) {
        writeConfig(s.uid, b.config || b);
        sendJSON(res, 200, { ok: true });
      }).catch(function (e) { sendJSON(res, 400, { ok: false, error: e.message }); });
    }
    return sendJSON(res, 405, { ok: false, error: '不支持的方法' });
  }
  return sendJSON(res, 404, { ok: false, error: '未知接口' });
}

/* ---------- 静态文件 ---------- */
function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { rel = pathname; }
  if (rel === '/' || rel === '') rel = '/index.html';

  const file = path.normalize(path.join(ROOT, rel));
  // 防目录穿越
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403); return res.end('Forbidden');
  }
  // 只对外提供前端资源
  if (/(^|[\\/])(server\.js|package\.json|node_modules|\.git|\.workbuddy)([\\/]|$)/.test(rel) ||
      rel === '/data' || rel.indexOf('/data/') === 0) {
    res.writeHead(404); return res.end('Not found');
  }

  fs.stat(file, function (err, st) {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Length': st.size
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------- 服务入口 ---------- */
const server = http.createServer(function (req, res) {
  let parsed;
  try { parsed = new URL(req.url, 'http://localhost'); }
  catch (e) { res.writeHead(400); return res.end('Bad request'); }

  const pathname = parsed.pathname;

  if (pathname === '/api/health') {
    return sendJSON(res, 200, { ok: true, proxy: true, service: 'tokey-monitor' });
  }

  if (pathname.indexOf('/api/auth/') === 0 || pathname === '/api/config') {
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    return handleAuth(req, res, pathname);
  }

  if (pathname === '/api/proxy') {
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    // 未登录不能借用本站代理，避免 link 被当成开放转发器
    if (!sessionOf(req)) return sendJSON(res, 401, { ok: false, error: '请先登录后再使用代理查询' });
    if (req.method !== 'GET') return sendJSON(res, 405, { ok: false, error: '仅支持 GET' });
    return handleProxy(req, res, parsed);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405); return res.end('Method Not Allowed');
  }
  serveStatic(req, res, pathname);
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('[tokey] listening on 0.0.0.0:' + PORT);
});
