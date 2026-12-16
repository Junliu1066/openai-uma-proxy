import { credentials } from './credentials.mjs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdminError, createAdminService } from './service.mjs';

const defaultRoot = fileURLToPath(new URL('../.pool-state', import.meta.url));
const sessionDuration = 30 * 24 * 60 * 60;
const digest = value => createHash('sha256').update(value).digest('hex');
const assetPaths = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript']],
  ['/dashboard.css', ['dashboard.css', 'text/css']],
  ['/credentials.js', ['credentials.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/refresh-channel.js', ['refresh-channel.js', 'text/javascript']],
  ['/launch.js', ['launch.js', 'text/javascript']],
  ['/account-switcher.js', ['account-switcher.js', 'text/javascript']],
  ['/account-switcher.css', ['account-switcher.css', 'text/css']],
  ['/style.css', ['style.css', 'text/css']],
]);
const baseHeaders = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
};
const nonce = () => randomBytes(32).toString('base64url');
function same(actual, expected) {
  return typeof actual === 'string' && actual.length === expected.length &&
    Buffer.byteLength(actual) === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function send(res, status, body, contentType = 'application/json') {
  res.writeHead(status, { ...baseHeaders, 'content-type': `${contentType}; charset=utf-8` });
  res.end(contentType === 'application/json' ? JSON.stringify(body) : body);
}

async function readJson(req, res, limit = 16 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new AdminError(415, 'json_required', '请求必须使用 JSON。');
  }
  const parts = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > limit) {
      res.setHeader('connection', 'close');
      throw new AdminError(413, 'request_too_large', '请求超出大小限制。');
    }
    parts.push(part);
  }
  try {
    const value = JSON.parse(Buffer.concat(parts, size).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid object');
    return value;
  } catch { throw new AdminError(400, 'invalid_json', '请求不是有效的 JSON 对象。'); }
}

function dashboardFilters(url) {
  const filters = { range: 'today', grain: 'hour' };
  const seen = new Set();
  for (const [key, value] of new URL(url, 'http://localhost').searchParams) {
    if (seen.has(key) || !['range', 'grain', 'platform', 'group', 'model'].includes(key) ||
        value.length > 128 || /[\x00-\x1f\x7f]/u.test(value) ||
        (key === 'range' && !['today', 'yesterday', '7d', '30d'].includes(value)) ||
        (key === 'grain' && !['hour', 'day'].includes(value))) {
      throw new AdminError(400, 'invalid_dashboard_filter', '仪表盘筛选条件无效。');
    }
    seen.add(key);
    if (value) filters[key] = value;
  }
  return filters;
}

function loadPassword(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = resolve(root, 'admin-password.txt');
  try { writeFileSync(path, nonce() + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const password = readFileSync(path, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(password)) throw new Error('管理密码文件格式无效。');
  return password;
}

export function createAdminServer({ root = defaultRoot, service = createAdminService({ root }), now = Date.now } = {}) {
  const password = loadPassword(root);
  const sessionPath = resolve(root, 'admin-session.json');
  function currentSession() {
    try { return JSON.parse(readFileSync(sessionPath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const server = createServer({ requestTimeout: 20000, headersTimeout: 10000 }, async (req, res) => {
    try {
      const port = req.socket.localPort;
      const host = port === 80 ? '127.0.0.1' : `127.0.0.1:${port}`;
      const origin = `http://${host}`;
      if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== host ||
          (req.headers.origin !== undefined && req.headers.origin !== origin) ||
          (req.method !== 'GET' && req.headers.origin !== origin)) {
        throw new AdminError(403, 'local_origin_required', '此操作仅允许管理台本机来源。');
      }
      const cookieName = `uma_admin_${port}`;
      const cookieFlags = 'Path=/api; HttpOnly; SameSite=Strict';
      if (req.url === '/api/session' && req.method === 'POST') {
        const input = await readJson(req, res);
        if (!same(input.password, password) || Object.keys(input).length !== 1) {
          throw new AdminError(401, 'invalid_password', '管理密码不正确，请重新输入。');
        }
        const id = nonce();
        const session = { hash: digest(id), csrf: nonce(), expires: now() + sessionDuration * 1000 };
        const temp = sessionPath + '.' + nonce();
        writeFileSync(temp, JSON.stringify(session), { flag: 'wx', mode: 0o600 });
        renameSync(temp, sessionPath);
        res.setHeader('set-cookie', `${cookieName}=${id}; ${cookieFlags}; Max-Age=${sessionDuration}`);
        return send(res, 200, { csrf: session.csrf });
      }
      if (req.url?.startsWith('/api/')) {
        const cookies = (req.headers.cookie ?? '').split(';').map(part => part.trim())
          .filter(part => part.startsWith(`${cookieName}=`));
        const session = currentSession();
        if (!session || !(now() < session.expires) || cookies.length !== 1 ||
            !same(digest(cookies[0].slice(cookieName.length + 1)), session.hash)) {
          throw new AdminError(401, 'session_required', '请登录管理台。');
        }
        if (req.method === 'GET' && req.url === '/api/session' && req.headers['x-admin-request'] === '1') {
          return send(res, 200, { csrf: session.csrf });
        }
        if (!same(req.headers['x-csrf-token'], session.csrf)) {
          throw new AdminError(401, 'csrf_required', '登录状态已变化，请刷新页面。');
        }
        if (req.method === 'GET' && req.url === '/api/session') return send(res, 200, { csrf: session.csrf });
        if (req.method === 'POST' && req.url === '/api/logout') {
          rmSync(sessionPath);
          res.setHeader('set-cookie', `${cookieName}=; ${cookieFlags}; Max-Age=0`);
          return send(res, 200, { ok: true });
        }
        if (req.method === 'GET' && req.url.split('?', 1)[0] === '/api/quota-cycles') {
          const params = new URL(req.url, origin).searchParams;
          if (params.size !== 1 || !params.has('account')) throw new AdminError(400, 'invalid_account', '请选择一个账号。');
          return send(res, 200, await service.quotaCycles(params.get('account')));
        }
        if (req.method === 'GET' && req.url.split('?', 1)[0] === '/api/dashboard') {
          return send(res, 200, await service.dashboard(dashboardFilters(req.url)));
        }
        if (req.method === 'GET' && req.url === '/api/removal-progress') return send(res, 200, service.removalProgress());
        if (req.method === 'GET' && req.url === '/api/state') return send(res, 200, await service.state());
        if (req.method === 'POST' && req.url === '/api/credentials') {
          return send(res, 200, credentials(root, await readJson(req, res, 512 * 1024), now));
        }
        if (req.method === 'POST' && req.url === '/api/action') {
          const input = await readJson(req, res);
          // A legacy client can issue a first key, but it cannot blindly replace
          // or revoke an existing one. Two HTTP calls may arrive on separate ticks.
          if (['key-create', 'key-revoke'].includes(input.action) && !Object.hasOwn(input, 'expectedVersion')) {
            input.expectedVersion = null;
          }
          return send(res, 200, { ok: true, details: await service.action(input) });
        }
      }
      const asset = assetPaths.get(req.url);
      if (req.method === 'GET' && asset) {
        const [name, contentType] = asset;
        try { return send(res, 200, await readFile(new URL(`./web/${name}`, import.meta.url)), contentType); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      throw new AdminError(404, 'not_found', '路径不存在。');
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof AdminError) {
        if (error.status === 429 && Number.isSafeInteger(error.retryAfter) && error.retryAfter >= 0) {
          res.setHeader('retry-after', String(error.retryAfter));
        }
        return send(res, error.status, { error: { code: error.code, message: error.message } });
      }
      send(res, 500, { error: { code: 'admin_error', message: '管理服务操作失败，请检查本地状态。' } });
    }
  });
  let shutdown;
  return {
    server,
    get entryUrl() {
      const port = server.address()?.port;
      if (!port) return;
      return `http://127.0.0.1${port === 80 ? '' : `:${port}`}/`;
    },
    close() {
      return shutdown ??= (async () => {
        // Keep status and the current login link available during a normal restart.
        await service.finishLogins();
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await Promise.all([closed, service.close()]);
      })();
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const port = args.length === 0 ? 18315 : args.length === 2 && args[0] === '--port' && /^\d+$/.test(args[1]) ? Number(args[1]) : NaN;
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('用法：node admin/server.mjs [--port PORT]');
    const admin = createAdminServer();
    const shutdown = () => void admin.close().catch(() => {
      console.error('管理服务退出时，部分实例未能确认停止。');
      process.exitCode = 1;
    });
    admin.server.once('error', error => {
      console.error(`管理台无法启动：${error.code ?? '未知错误'}`);
      process.exitCode = 1;
    });
    admin.server.listen(port, '127.0.0.1', () => {
      console.log(`本机管理台：${admin.entryUrl}，密码文件：${resolve(defaultRoot, 'admin-password.txt')}`);
      process.once('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
