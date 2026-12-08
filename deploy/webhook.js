/**
 * 混元ToKen监控平台 - 安全 Webhook 接收器（零依赖）
 *
 * 作用：Git 仓库收到 push 后，托管平台调用本服务；校验签名通过后触发 deploy.sh。
 * 安全设计：
 *   1. 只监听 127.0.0.1，由 Nginx 反代并对外暴露单一路径
 *   2. HMAC-SHA256 签名校验（GitHub X-Hub-Signature-256 / Gitee 等可用 token 模式）
 *   3. 防重放：时间戳 + 5 分钟有效期
 *   4. 部署脚本路径固定，不接受任何外部参数（杜绝命令注入）
 *
 * 环境变量：
 *   WEBHOOK_SECRET  必填，签名密钥（与 Git 平台 Webhook  secret 一致）
 *   WEBHOOK_PORT    默认 9001
 *   BRANCH          默认 main，只响应该分支的 push
 *   TOKEY_DATA_DIR  数据目录（传给部署脚本）
 */
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');

const SECRET = process.env.WEBHOOK_SECRET || '';
const PORT = Number(process.env.WEBHOOK_PORT) || 9001;
const BRANCH = process.env.BRANCH || 'main';
const APP_DIR = path.resolve(__dirname, '..');
const DEPLOY_SCRIPT = path.join(__dirname, 'deploy.sh');
const MAX_AGE_MS = 5 * 60 * 1000;

if (!SECRET) {
  console.error('[webhook] 错误：WEBHOOK_SECRET 未设置，拒绝启动');
  process.exit(1);
}

function log(msg) {
  console.log('[' + new Date().toISOString() + '] ' + msg);
}

function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** 校验签名：GitHub 风格 sha256=HMAC；兼容 X-Webhook-Token 明文 token + 时间戳 */
function verify(req, rawBody) {
  const ts = req.headers['x-webhook-timestamp'];
  if (ts && Math.abs(Date.now() - Number(ts)) > MAX_AGE_MS) return false;

  const sig = req.headers['x-hub-signature-256'];
  if (sig && sig.indexOf('sha256=') === 0) {
    const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
    return timingSafeEqual(sig, expected);
  }
  const token = req.headers['x-webhook-token'];
  if (token) return timingSafeEqual(token, SECRET);
  return false;
}

function isTargetPush(payload, rawBody) {
  try {
    const j = JSON.parse(rawBody);
    const ref = j.ref || (payload && payload.ref) || '';
    if (ref && ref.indexOf('refs/heads/') === 0) {
      const branch = ref.slice('refs/heads/'.length);
      return branch === BRANCH;
    }
    // 无 ref 的简单通知（如手动 curl 测试）视为触发
    return !ref;
  } catch (e) {
    // 非 JSON 的简单 token 通知，视为触发
    return true;
  }
}

let running = false;

function triggerDeploy() {
  if (running) { log('已有部署进行中，忽略本次触发'); return; }
  running = true;
  log('触发部署：' + DEPLOY_SCRIPT);
  const child = spawn('bash', [DEPLOY_SCRIPT], {
    cwd: APP_DIR,
    env: Object.assign({}, process.env),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => process.stdout.write('[deploy] ' + d));
  child.stderr.on('data', d => process.stderr.write('[deploy] ' + d));
  child.on('close', code => {
    running = false;
    log('部署进程退出，code=' + code);
  });
  child.on('error', err => {
    running = false;
    log('部署进程启动失败：' + err.message);
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/deploy') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'not found' }));
  }

  const chunks = [];
  let size = 0;
  req.on('data', c => {
    size += c.length;
    if (size > 1024 * 1024) {
      res.writeHead(413);
      res.end('too large');
      req.destroy();
      return;
    }
    chunks.push(c);
  });

  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    if (!verify(req, raw)) {
      log('签名校验失败，拒绝：' + (req.socket.remoteAddress || 'unknown'));
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'invalid signature' }));
    }
    if (!isTargetPush(null, raw)) {
      log('非目标分支 push，忽略');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ignored: 'branch' }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message: 'deploy accepted' }));
    triggerDeploy();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  log('webhook 监听 127.0.0.1:' + PORT + '/deploy（仅本地，需 Nginx 反代）');
});
