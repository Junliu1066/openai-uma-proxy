import { executorConnection } from './executor-socket.mjs';
import { setTeamFast } from '../pool/team-fast.mjs';
import { umaStatus } from '../compat/uma-status.mjs';
import { readTags, changeTags } from './tags.mjs';
import { requiredQualityModel, qualityModel, questions, qualityFile, qualityRateLimit, answer, publishProbe, lookupProbe } from './quality.mjs';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { request } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { workspaceIssue } from '../pool/workspace-identity.mjs';
import { WorkspaceError, workspaceChoice } from './workspaces.mjs';
import { ExitError } from '../pool/auto-egress.mjs';
import { beginReauthorization, desktopIdentity, ReauthorizationError } from '../pool/accounts.mjs';
import { existingWorkspace, bridgeEnv, catalogRevision, deleteLocalAccount, disableForRemoval, noExitSlotsMessage, readAccounts, routingIdentity, validId } from '../pool/accounts.mjs';
import { gateway, inspectResponsesSse, isResponsesSse, readBackendKey } from '../pool/gateway.mjs';
import { tagPolicy } from '../pool/tags.mjs';
import { createHealth } from '../pool/health.mjs';
import { servePoolStatus, readPoolStatus, serveRecovery, requestRecovery } from './pool-status.mjs';
import { createHistory } from '../pool/history.mjs';
import { quotaHeadroom, depletionMs, quotaInterval } from './quota-headroom.mjs';
import { quotaAvailability } from '../pool/quota-availability.mjs';
import { keyStore } from './keys.mjs';
import { launchKeys } from './codex-launch-keys.mjs';
import { launchCodex, LaunchError } from './codex-launch.mjs';
import { createDesktopLauncher, DesktopError } from './desktop-launch.mjs';
import { readGroups, changeGroups } from './groups.mjs';
import { readCredential, fetchQuota, proxyHandshakeFailed, quotaBindingRequired } from './usage.mjs';
import { openDefaultPrivate } from './default-private.mjs';
import { openAccountBrowser, showLoginBrowser } from './account-browser.mjs';

const accountsCli = fileURLToPath(new URL('../pool/accounts.mjs', import.meta.url));
const localScript = fileURLToPath(new URL('../local.sh', import.meta.url));
const defaultRoot = fileURLToPath(new URL('../.pool-state', import.meta.url));
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const actions = new Set([
  'tag-create', 'tag-rename', 'tag-delete', 'tag-move', 'codex-desktop', 'codex-cli', 'set-team-fast',
  'group-create', 'group-rename', 'group-delete', 'group-move',
  'add', 'enable', 'disable', 'login', 'authorize', 'reauthorize', 'start', 'stop', 'gateway-start', 'gateway-stop',
  'recover-model', 'quality-test', 'quality-result', 'quality-release', 'models', 'test', 'key-create', 'key-revoke', 'responses-test', 'onboard', 'set-failover', 'usage', 'remove',
]);
const activeLogin = login => login.phase === 'starting' || login.phase === 'running';
const loginView = ({ id, url, phase, message, attemptId }) => ({
  id, url, phase, ...(message ? { message } : {}), ...(attemptId && { reauthorizing: true, attemptId }),
});

// Only fixed labels and HTTP status numbers may leave the login process.
const loginErrors = new Map(Object.entries({
  invalid_state: '授权链接与本次登录不匹配，请使用当前账号的新链接。',
  invalid_callback: '回调内容无效，请重新授权。',
  callback_timeout: '等待授权已超时，请从原账号重新授权。',
  port_in_use: '本机授权端口正在使用，请等其他登录结束。',
  server_start_failed: '本机授权服务启动失败，请检查端口。',
  access_denied: '授权被拒绝，请确认登录账号及权限。',
  invalid_grant: '授权码已失效或被拒绝，请重新授权。',
  unsupported_country_region_territory: '服务方不支持本次请求所在地区。',
  connection_refused: '换取凭证时连接被拒绝，请检查该账号的代理服务。',
  dns_failed: '换取凭证时域名解析失败，请检查网络。',
  tls_failed: '换取凭证时证书校验失败，请检查网络和系统时间。',
  timeout: '换取凭证时连接超时，请检查该账号的网络。',
  request_or_response_failed: '换取凭证时请求失败或响应无法读取。',
  save_failed: '凭证保存失败，请检查账号目录权限和磁盘空间。',
}));
function diagnostic(line) {
  const m = /^Codex OAuth: stage=(callback|callback_listener|token_exchange|persistence|login_or_persistence) (?:http=([1-5][0-9]{2}) )?code=([a-z_]+)$/.exec(line);
  if (!m) return;
  if (!loginErrors.has(m[3]) && !['unknown', 'unclassified', 'invalid_request', 'invalid_client', 'unauthorized_client', 'server_error', 'temporarily_unavailable', 'no_code', 'no_state'].includes(m[3])) return;
  const detail = loginErrors.get(m[3]) ?? (m[1] === 'token_exchange' ? '服务方未能签发凭证。' : '授权未完成，程序没有返回更具体的原因。');
  return detail + (m[2] ? ' HTTP ' + m[2] : '');
}
const emptyStats = () => ({
  requests: 0, ok: 0, failed: 0, lastStatus: null, lastAt: null,
  inputTokens: 0, outputTokens: 0, cachedTokens: 0,
  consecutive429: 0, cooldownUntil: null, lastError: null,
});

function oauthUrl(line) {
  if (!line.startsWith('https://auth.openai.com/') || /[\s\x00-\x1f\x7f]/.test(line)) return;
  const url = URL.parse(line);
  if (url?.origin === 'https://auth.openai.com' && url.pathname === '/oauth/authorize' && !url.hash &&
      !url.username && !url.password && !url.searchParams.has('code') && !url.searchParams.has('access_token')) return url.href;
}

function watchLoginLines(stdout, onLine) {
  let line = '', discarded = false;
  stdout.setEncoding('utf8');
  stdout.on('data', chunk => {
    for (const segment of chunk.match(/[^\n]+|\n/g) ?? []) {
      if (segment === '\n') {
        if (!discarded) onLine(line.trim());
        line = '';
        discarded = false;
      } else if (!discarded) {
        if (line.length + segment.length <= 8192) line += segment;
        else { line = ''; discarded = true; }
      }
    }
  });
}

export class AdminError extends Error {
  constructor(status, code, message, retryAfter) {
    super(message);
    this.status = status;
    this.code = code;
    if (status === 429 && Number.isSafeInteger(retryAfter) && retryAfter >= 0) this.retryAfter = retryAfter;
  }
}

function bridge(root, id, action, signal) {
  return spawn('/bin/bash', [localScript, '--pool-account', root, id, action], { stdio: 'ignore', env: bridgeEnv(), signal });
}

function exited(child) {
  return new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('exit', status => resolve(status === 0));
  });
}

function runAccountChange(root, action, ids) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [accountsCli, '--root', root, action, ...ids], { maxBuffer: 16 * 1024 }, (error, _stdout, stderr) => {
      if (action === 'add' && error?.code === 2) {
        reject(new AdminError(409, 'account_change_failed', stderr.trim()));
        return;
      }
      if (action === 'add' && error?.code === 1 && stderr.trim() === noExitSlotsMessage) {
        reject(new AdminError(409, 'account_change_failed', '独立出口槽已用完。请补充一个可用的独立出口后再接入账号。'));
        return;
      }
      resolve(!error);
    });
  });
}

function loopbackRequest(port, path, { key, body, timeout = 3000, extraHeaders = {}, cancel } = {}) {
  const headers = { ...extraHeaders };
  if (key) headers.authorization = `Bearer ${key}`;
  if (body) Object.assign(headers, {
    'content-type': 'application/json', 'content-length': Buffer.byteLength(body), accept: 'text/event-stream',
  });
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(timeout);
    const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
    const outgoing = request({ hostname: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', headers, signal, agent: false }, resolve);
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

function closeServer(server) {
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
}

function canonicalRoot(root) {
  const absolute = resolve(root);
  return join(realpathSync(dirname(absolute)), basename(absolute));
}

async function modelPayload(response, limit) {
  if (response.statusCode !== 200) {
    response.destroy();
    return [];
  }
  const parts = [];
  let size = 0;
  for await (const part of response) {
    size += part.length;
    if (size > limit) throw new Error('Model response too large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts, size).toString('utf8'));
}

async function modelIds(response) {
  if (response.statusCode !== 200) { response.destroy(); return []; }
  const { data } = await modelPayload(response, 256 * 1024);
  if (!Array.isArray(data)) throw new Error('Invalid model response');
  return [...new Set(data.map(row => row?.id).filter(id => typeof id === 'string' && modelPattern.test(id)))];
}

function portFree(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = result => { socket.destroy(); resolve(result); };
    socket.setTimeout(500, () => finish(false));
    socket.once('connect', () => finish(false));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'));
  });
}

export function createAdminService({
  root = defaultRoot, gatewayPort = 18316,
  accounts = () => readAccounts(root),
  backendKey = id => readBackendKey(root, id),
  checkAuthorized = (id, signal) => exited(bridge(root, id, 'check-authorized', signal)),
  startChild = (id, command = 'serve') => bridge(root, id, command),
  startLogin = id => spawn(process.execPath, [accountsCli, '--root', root, 'login', id], { stdio: ['pipe', 'pipe', 'pipe'] }),
  startReauthorization = id => spawn('/bin/bash', [localScript, '--pool-account', root, id, 'reauthorize'], {
    stdio: ['pipe', 'pipe', 'pipe'], env: bridgeEnv(),
  }),
  verifyWorkspace = workspaceChoice,
  accountPortFree = portFree,
  openBrowser = openAccountBrowser,
  openIncognito = openDefaultPrivate,
  openDefaultBrowser = url => exited(spawn('/usr/bin/open', [url], { stdio: 'ignore' })),
  now = Date.now,
  readQuota = fetchQuota,
  openCodex = launchCodex,
  desktopLauncher,
  desktopTimeoutMs = 12 * 60_000,
  residentPool = false,
  residentFixed = false,
  onUnexpectedExit = () => {},
  disableAccount = disableForRemoval,
  purgeAccount = deleteLocalAccount,
  changeAccounts = (action, ids) => runAccountChange(root, action, ids),
} = {}) {
  root = canonicalRoot(root);
  // Enforce the pool's path and permission checks before operating on key state.
  readAccounts(root);
  const keys = keyStore(root);
  const launch = launchKeys(root, validId);
  const poolKeys = keyStore(root, { pool: true });
  let history;
  const getHistory = () => history ??= createHistory(root);
  const instances = new Map();
  const probes = new Map();
  const logins = new Map();
  const desktopLaunches = new Map();
  let preparingDesktop, identityChanges = 0;
  const removalTokens = new Map();
  const removing = new Map();
  const statistics = new Map();
  const events = [];
  // Accounts served by another process (the login LaunchAgent) that this console did not start.
  const externals = new Set();
  const usageCache = new Map();
  const availability = quotaAvailability(root);
  const sampling = new Map();
  const generations = new Map();
  function currentUsage(id, owner = routingIdentity(root,id)) {
    const entry = usageCache.get(id);
    return entry?.owner === owner ? entry : undefined;
  }
  function qualityRestricted(id, state) {
    const owner = state?.owner && routingIdentity(root,id);
    return state?.until > now() && (!owner || state.owner === owner);
  }
  function qualityStatus(id) {
    try { return { quality: qualityFile(root,id,'status') }; }
    catch { return { qualityError: '无法读取质量状态，暂不可进入账号池。' }; }
  }
  function forecast(row) {
    const time = now(), entry = currentUsage(row.id);
    const sample = sampling.get(row.id);
    if (!sample?.pending && time - (sample?.at ?? -Infinity) >= quotaInterval &&
        time - (entry?.at ?? -Infinity) >= quotaInterval) {
      const next = { at: time, pending: true };
      sampling.set(row.id, next);
      void usage(row, { background: true })
        .catch(() => event('usage', { id: row.id, outcome: 'failed' }))
        .finally(() => { next.pending = false; });
    }
    const ms = depletionMs(entry, time);
    const left = quotaHeadroom(entry, time);
    const risk = left !== null && left <= 20 && Number.isFinite(ms);
    // Estimate one request from the last duration and the observed quota
    // change per completed request. No token-to-subscription conversion.
    const count = entry?.requests - entry?.previous?.requests;
    const perRequest = count > 0 ? (entry.at - entry.previous.at) / count : 0;
    const horizon = Math.max(quotaInterval, generations.get(row.id)?.duration ?? 0, perRequest);
    return { ms, risk, urgent: risk && ms <= horizon };
  }
  let failover = false;
  let proxy, statusServer, recoveryServer;
  const health = createHealth({ now, root });
  const routingStatus = () => ({
    ...health.readSnapshot(), failover: residentPool || failover,
    running: [...instances].filter(([, entry]) => entry.phase === 'running').map(([id]) => id),
  });
  const accountReads = new Map();
  const accountReadActions = new Set(['quality-test', 'recover-model', 'usage', 'models', 'test', 'responses-test']);
  const cancelQuality = new AbortController();
  let pending = Promise.resolve();
  let renewalQueued = false;
  let draining = false;
  let closing = false;

  function event(action, fields = {}) {
    events.unshift({ at: new Date(now()).toISOString(), action, ...fields });
    if (events.length > 100) events.pop();
  }

  function observeResult({ id, status, path, completed, usage, interrupted, retried }) {
    const time = now();
    const stats = statistics.get(id) ?? emptyStats();
    const unknown = completed === null && !interrupted && status >= 200 && status < 300;
    const succeeds = !unknown && status >= 200 && status < 300 && !interrupted && completed !== false;
    stats.requests++;
    if (unknown) stats.unknown = (stats.unknown ?? 0) + 1;
    else if (succeeds) stats.ok++;
    else stats.failed++;
    stats.lastAt = new Date(time).toISOString();
    stats.lastStatus = status;
    for (const field of ['inputTokens', 'outputTokens', 'cachedTokens']) {
      stats[field] = Math.min(Number.MAX_SAFE_INTEGER, stats[field] + (usage?.[field] ?? 0));
    }
    stats.consecutive429 = status === 429 ? stats.consecutive429 + 1 : 0;
    stats.lastError = succeeds || unknown ? null : interrupted ? 'interrupted' : status >= 400 ? `http_${status}` : 'incomplete_response';
    statistics.set(id, stats);
    const action = path === '/v1/messages' ? 'messages' : path === '/v1/models' ? 'models' : path === '/v1/chat/completions' ? 'chat.completions' : 'responses';
    event(action, {
      id, status, ...(completed !== undefined && { completed }), ...(usage && { usage }),
      ...(interrupted && { interrupted }), ...(retried && { retried }),
    });
  }

  function stopLogin(login) {
    if (login.attemptId) {
      login.canceled = true;
      login.url = null;
      login.message = '正在取消重新授权。';
      login.browserAbort?.abort();
    }
    if (!login.exited) login.child.kill('SIGTERM');
  }

  async function cancelReauthorization({ ids, attemptId, action, ...extra }) {
    if (Object.keys(extra).length) throw new AdminError(400, 'invalid_action', '取消授权参数无效。');
    const login = Array.isArray(ids) && ids.length === 1 && logins.get(ids[0]);
    if (!login?.attemptId || login.attemptId !== attemptId || !activeLogin(login)) {
      throw new AdminError(409, 'stale_login', '本次重新授权已结束或已更新，请刷新查看。');
    }
    if (!login.canceled) stopLogin(login);
    const timeout = new AbortController();
    try {
      await Promise.race([login.done, delay(6000, undefined, { signal: timeout.signal })]);
      return { logins: [loginView(login)] };
    } finally { timeout.abort(); }
  }

  async function openLoginWindow(login, browser) {
    if (browser === 'incognito') return showLoginBrowser(login, root, accounts, (_, row, url, signal) => {
      const handle = openIncognito(url, row.environment.proxyPort, signal);
      return { closed: handle.closed, ready: handle.ready.then(opened => ({ opened, message: opened ? '已打开隐私浏览器。' : '默认浏览器无痕窗口未打开，请检查浏览器支持及 macOS 自动化和辅助功能权限。' })) };
    }, '隐私浏览器');
    if (browser === 'chrome') return showLoginBrowser(login, root, accounts, openBrowser);
    const url = login.url;
    const opened = await openDefaultBrowser(url);
    const message = opened ? '已打开系统默认浏览器，等待官方登录回调。' : '默认浏览器打开失败，可重试或选择 Chrome。';
    if (login.phase === 'running' && login.url === url) login.message = message;
    return { opened, message };
  }

  async function onboard(ids, byId, mode = 'new', target, browser = 'default') {
    const existing = mode !== 'new', renew = mode === 'renew';
    if (Array.from(logins.values()).some(activeLogin)) {
      throw new AdminError(409, 'login_in_progress', '已有 OAuth 登录正在使用本机回调端口。');
    }
    let [id] = ids;
    if (!id) {
      let number = 1;
      while (byId.has(`account-${number}`)) number++;
      id = `account-${number}`;
    }
    if (existing && !renew && await checkAuthorized(id)) return { alreadyAuthorized: true, ids: [id] };
    if (instances.has(id)) throw new AdminError(409, 'instance_busy', '请先停止账号实例再授权。');
    if (!existing && byId.has(id)) throw new AdminError(409, 'already_registered', '账号已登记；请使用原有登录操作。');
    if (!existing && !await changeAccounts('add', [id])) {
      throw new AdminError(409, 'account_change_failed', '账号登记失败。请检查账号清单。');
    }
    if (closing) throw new AdminError(503, 'admin_stopping', '管理服务正在停止。');
    let replacement, child;
    let proxyPort = accounts().find(row => row.id === id)?.environment?.proxyPort;
    if (renew) {
      const row = byId.get(id);
      if (row.enabled || !await accountPortFree(row.port)) {
        throw new AdminError(409, 'instance_busy', '请先停用账号并在原处停止实例，等待账号端口释放后再重新授权。');
      }
      if (!workspaceIssue(join(root,'accounts',id)) && !await checkAuthorized(id)) throw new AdminError(409, 'missing_authorization', '需要可识别的原授权记录才能重新授权。');
      try {
        replacement = await beginReauthorization(root, id, target);
        if (closing) throw new AdminError(503, 'admin_stopping', '管理服务正在停止。');
        proxyPort = replacement.proxyPort;
        child = startReauthorization(id);
      } catch (error) {
        replacement?.release();
        if (error instanceof AdminError) throw error;
        throw new AdminError(409, 'reauthorization_failed', error instanceof ReauthorizationError
          ? error.message : '无法安全开始重新授权，请检查原授权、账号目录和出口。');
      }
    } else child = startLogin(id);
    const login = { id, child, proxyPort, phase: 'starting', url: null };
    if (renew) login.attemptId = randomBytes(16).toString('hex');
    // A callback can win the race and close stdin while a manual submission is pending.
    child.stdin?.on('error', () => { login.inputClosed = true; });
    logins.set(id, login);
    let announce;
    const announced = new Promise(resolve => { announce = resolve; });
    // The fixed CLI's login process owns the callback and only its validated authorize URL leaves stdout.
    const terminal = new Promise(resolve => {
      const ended = status => {
        login.exited = true;
        login.url = null;
        resolve(status === 0);
      };
      child.once('error', () => {
        // A failed signal can emit error while the child still owns the stage.
        if (!renew || !child.pid) ended(null);
      });
      // Real children can exit before their last diagnostic is drained.
      child.once(child.stderr ? 'close' : 'exit', ended);
    });
    let failure, progress;
    if (child.stderr) watchLoginLines(child.stderr, line => {
      failure ??= diagnostic(line);
    });
    watchLoginLines(child.stdout, line => {
      if (login.exited || login.canceled) return;
      // The CLI may print an interactive prompt without a trailing newline.
      const stage = /UMA_OAUTH (exchanging|preparing_record|saved)$/.exec(line)?.[1];
      if (stage) {
        progress = stage;
        login.url = null;
        login.message = stage === 'exchanging' ? '已收到回调，正在换取凭证。' : '正在保存并检查凭证。';
        return;
      }
      const url = oauthUrl(line);
      if (!url || progress) return;
      if (closing || login.phase !== 'starting') return;
      login.phase = 'running';
      login.url = url;
      void openLoginWindow(login, browser).finally(announce);
    });
    login.done = terminal.then(async succeeded => {
      login.browserAbort?.abort();
      await login.opening;
      await login.browser;
      if (renew) {
        try {
          if (succeeded && !failure && !login.canceled) {
            login.message = '正在核对原用户和工作区。';
            await replacement.replace(verifyWorkspace, () => login.canceled || closing);
          }
        } catch (error) {
          failure = error instanceof ReauthorizationError || error instanceof WorkspaceError
            ? error.message : '无法安全核对或保存新授权。';
        } finally {
          const replaced = replacement.committed;
          if (replaced) {
            usageCache.delete(id);
            sampling.delete(id);
            removalTokens.delete(id);
          }
          login.phase = replaced ? 'done' : 'failed';
          login.message = replaced ? '已核对原用户和工作区，重新授权成功。'
            : (login.canceled ? '已取消重新授权。' : failure ?? '未完成重新授权，请检查授权窗口和绑定出口。') + '已保留原授权记录。';
          if (replaced && failure) login.message += '请检查账号清单锁是否已释放。';
          try { replacement.release(); }
          catch { login.message += '临时目录或账号锁未能清理，请检查后再操作。'; }
          replacement = undefined;
          event('reauthorize', { id, outcome: replaced ? 'ok' : login.canceled ? 'canceled' : 'failed' });
          announce();
        }
        return;
      }
      let authorized = false;
      try { authorized = succeeded && !failure && !login.canceled && await checkAuthorized(id); }
      catch { /* The existing local authorization check is authoritative. */ }
      delete login.message;
      if (!authorized) {
        login.message = failure ?? ({
          exchanging: '已收到回调，但未完成凭证交换。',
          preparing_record: '已收到凭证响应，但账号信息处理或保存失败。',
          saved: '程序报告已保存，但本机凭证检查未通过。',
        }[progress] ?? '授权程序已结束，未取得有效凭证。请在原账号重新授权。');
      }
      if (authorized) {
        try {
          const enabled = await changeAccounts('enable', [id]);
          login.message = enabled ? '手动授权完成，账号已入池。' : '已授权，入池失败。请在账号管理中重试启用。';
        } catch {
          login.message = '已授权，入池失败。请在账号管理中重试启用。';
        }
      }
      login.phase = authorized ? 'done' : 'failed';
      event(authorized ? 'authorized' : 'onboard', { id, outcome: authorized ? 'ok' : 'failed' });
      announce();
    });
    const timeout = new AbortController();
    try {
      await Promise.race([announced, delay(8000, undefined, { signal: timeout.signal })]);
      return { logins: [loginView(login)] };
    } finally { timeout.abort(); }
  }

  async function start(row, diagnostic = false) {
    if (diagnostic && (instances.has(row.id) || externals.has(row.id))) throw new AdminError(409, 'instance_busy', '账号实例仍在运行或停止中，请稍后再试。');
    const login = logins.get(row.id);
    if (login && activeLogin(login)) throw new AdminError(409, 'login_in_progress', '请等待账号 OAuth 登录结束。');
    if (instances.get(row.id)?.phase === 'running') return;
    if (instances.has(row.id)) throw new AdminError(409, 'instance_busy', '实例正在切换状态。');
    if (!residentPool && externals.has(row.id)) return { external: true };
    if (!await checkAuthorized(row.id)) {
      throw new AdminError(409, 'account_not_ready', '未找到可用的本地授权凭据，请先授权。');
    }
    if (!diagnostic && !row.enabled) {
      throw new AdminError(409, 'account_not_ready', '常驻运行前请先启用账号。');
    }
    try {
      const existing = await loopbackRequest(row.port, '/v1/models', { timeout: 300 });
      existing.destroy();
      throw new Error('Port in use');
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') {
        throw new AdminError(409, 'port_in_use', '账号端口不可用。');
      }
    }
    const child = startChild(row.id, diagnostic ? 'serve-test' : 'serve');
    const instance = { child, port: row.port, phase: 'starting', done: exited(child) };
    instances.set(row.id, instance);
    void instance.done.then(ok => {
      if (instance.phase !== 'stopping') event('instance-exit', { id: row.id, outcome: ok ? 'stopped' : 'failed' });
      instances.delete(row.id);
      if (!diagnostic && !closing && instance.phase === 'running') onUnexpectedExit(row.id);
    });
    const deadline = performance.now() + 6000;
    while (!closing && instances.has(row.id) && performance.now() < deadline) {
      try {
        const response = await loopbackRequest(row.port, '/v1/models', { timeout: 400 });
        response.destroy();
        if (response.statusCode === 401 && instances.get(row.id) === instance) {
          instance.phase = 'running';
          return;
        }
      } catch { /* The instance may still be preparing the pinned executable. */ }
      await delay(80);
    }
    await stop(row.id);
    throw new AdminError(503, 'instance_start_failed', '实例未能启动。请确认发布包、端口和授权状态。');
  }

  async function stop(id) {
    if (externals.has(id)) {
      throw new AdminError(409, 'external_instance', '该实例由常驻服务持有，请在终端停止常驻服务后再操作。');
    }
    const instance = instances.get(id);
    if (!instance) return;
    instance.phase = 'stopping';
    instance.child.kill('SIGTERM');
    const controller = new AbortController();
    try {
      const done = await Promise.race([instance.done.then(() => true), delay(4000, false, { signal: controller.signal })]);
      if (!done) throw new AdminError(503, 'instance_stop_failed', '实例尚未停止，请稍后重试。');
    } finally { controller.abort(); }
  }

  async function startGateway() {
    if (proxy?.listening) return;
    const server = gateway({
      root, accounts, observeUsage: true,
      connectExecutor: (row, cb) => executorConnection(id => instances.get(id), row, cb),
      backendKey(id, port) {
        if (instances.get(id)?.phase !== 'running' || instances.get(id).port !== port) throw new Error('Account instance not managed');
        return backendKey(id);
      },
      authorizeKey(key, path) {
        if (key.startsWith('launch.') || key.startsWith('launchcheck.')) return launch.authorize(key, path, now());
        const probe = probes.get(key);
        if (probe?.path === path) return probe.id;
        return lookupProbe(root,key,path,now()) ?? keys.authorize(key);
      },
      poolAuthorize(key) {
        return !residentFixed && poolKeys.authorize(key) === 'pool';
      },
      now, health, persistBindings: true, quotaForecast: forecast, quotaHint: row => quotaHeadroom(currentUsage(row.id), now()),
      poolAvailable(row) {
        if (instances.get(row.id)?.phase !== 'running' || workspaceIssue(join(root,'accounts',row.id))) return false;
        const { quality, qualityError } = qualityStatus(row.id);
        return !qualityError && !qualityRestricted(row.id, quality);
      },
      allowFailover: () => residentPool || failover,
      onFailover: info => event('failover', info),
      onResult: observeResult,
      onRequest: row => {
        if (row.success === true && row.account) {
          const count = (generations.get(row.account)?.count ?? 0) + 1;
          generations.set(row.account, { count, duration:row.durationMs });
        }
        return getHistory().record(row);
      },
    });
    server.prependListener('request', (req, res) => {
      if (req.method !== 'GET' || !['/v1/models', '/v1/models/catalog/codex'].includes(req.url) || req.headers.origin !== undefined || !req.headers.authorization?.startsWith('Bearer launchcheck.') ||
          req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== `127.0.0.1:${req.socket.localPort}`) return;
      const id = launch.authorize(req.headers.authorization.slice(7), '/v1/models', now());
      if (!id || id !== req.headers['x-uma-launch-id']) return;
      const proof = launch.proof(id, req.headers['x-uma-challenge']);
      if (proof) res.setHeader('x-uma-proof', proof);
    });
    try { await listen(server, gatewayPort); }
    catch { throw new AdminError(409, 'gateway_unavailable', '网关端口不可用。'); }
    if (residentPool) {
      try {
        statusServer = await servePoolStatus(root, routingStatus);
        recoveryServer = await serveRecovery(root, server.recoverModel);
      }
      catch {
        console.warn('号池正在运行，管理台状态同步不可用。请检查私有目录和路径长度。');
      }
    }
    proxy = server;
  }

  async function stopGateway() {
    if (recoveryServer) {
      await new Promise(resolve => recoveryServer.close(resolve));
      recoveryServer = undefined;
    }
    if (statusServer) {
      await new Promise(resolve => statusServer.close(resolve));
      statusServer = undefined;
    }
    if (proxy) await closeServer(proxy);
    proxy = undefined;
  }

  // The resident LoginAgent owns the gateway port; only trust a listener that still demands a Key.
  async function probeGateway() {
    try {
      const response = await loopbackRequest(gatewayPort, '/v1/models', { timeout: 500 });
      response.destroy();
      return response.statusCode === 401 || response.statusCode === 403;
    } catch { return false; }
  }

  function ready(row) {
    return row.enabled && (instances.get(row.id)?.phase === 'running' || externals.has(row.id));
  }

  // Detect instances owned by the resident LoginAgent so their ports stay usable here.
  async function refreshExternals(rows = accounts()) {
    // Keep the probe fan-out bounded so a long account list cannot exhaust sockets.
    for (let offset = 0; offset < rows.length; offset += 8) {
      await Promise.all(rows.slice(offset, offset + 8).map(async row => {
        externals.delete(row.id);
        if (!row.enabled || instances.has(row.id)) return;
        try {
          // A keyless probe must be refused: an open listener on this port is not our gateway.
          const anonymous = await loopbackRequest(row.port, '/v1/models', { timeout: 400 });
          anonymous.destroy();
          if (anonymous.statusCode !== 401) return;
          // Only a listener that accepts this account's own Key and answers with a real
          // model directory counts as serving this account.
          const keyed = await loopbackRequest(row.port, '/v1/models', { key: backendKey(row.id), timeout: 800 });
          // modelIds must consume the body itself; resuming first discards it.
          const models = await modelIds(keyed);
          if (models.length) externals.add(row.id);
        } catch { /* Unknown listener: leave the account stopped rather than trusting it. */ }
      }));
    }
  }

  async function usage(row, { force = true, background = false } = {}) {
    const owner = routingIdentity(root,row.id);
    const issue = workspaceIssue(join(root,'accounts',row.id));
    if (issue) return { id: row.id, usage: null, error: issue, issue: 'expired' };
    const cached = currentUsage(row.id, owner);
    if (!force && cached && now() - cached.at < 60000) return { id: row.id, usage: cached.value, error: null };
    if (background && !row.enabled) return;
    if (!row.environment) return { id: row.id, usage: cached?.value ?? null, error: quotaBindingRequired };
    if (!await checkAuthorized(row.id)) {
      return { id: row.id, usage: null, error: '未找到可用的本地授权凭据，请先授权。' };
    }
    try {
      const readStarted = now();
      const value = await readQuota(root, row.id, { usageOnly: background });
      // Never cache an empty reading: it must not replace the last good snapshot.
      if (!value) throw Object.assign(new Error('empty reading'), { code: 'parse' });
      if (owner !== routingIdentity(root,row.id)) return { id: row.id, usage: null, error: '账号或工作区已变化，请重新更新额度。' };
      const last = currentUsage(row.id, owner);
      const at = now();
      try {
        availability.record(row.id, owner, value, readStarted, at);
      } catch {
        event('quota-state-write-failed', { id: row.id });
        return { id: row.id, usage: value, error: '额度状态保存失败，请检查本机存储后重新刷新。', issue: 'error' };
      }
      if (background && (!sampling.has(row.id) || last !== cached)) return;
      if (background && last?.value.subscription) value.subscription = last.value.subscription;
      const previous = last && at - last.at < quotaInterval / 2 ? last.previous
        : last && { at: last.at, value: last.value, requests: last.requests };
      usageCache.set(row.id, { owner, at, value, previous, requests: generations.get(row.id)?.count ?? 0 });
      if (owner) {
        try { getHistory().recordQuota(row.id, owner, value, readStarted, at); }
        catch { event('quota-history-write-failed'); }
      }
      return { id: row.id, usage: value, error: null };
    } catch (error) {
      if (error.code === 'workspace_mismatch') {
        usageCache.delete(row.id);
        return { id: row.id, usage: null, error: error.message, issue: 'expired' };
      }
      event('usage', { id: row.id, outcome: 'failed' });
      const reason = error.code === 'network' && error.exitCode === 28 ? '额度更新超时，请稍后刷新。'
        : proxyHandshakeFailed(error) ? '代理已连接，但安全连接建立失败，未能更新额度。'
        : error.code === 'network'
        ? '当前网络无法连接 OpenAI；请确认本机代理可用后重试。'
        : error.code === 'auth' ? '登录状态可能已失效，请重新授权该账号。'
        : error.code === 'parse' ? '上游返回了无法解析的内容。'
        : `上游 HTTP ${error.status ?? '错误'}`;
      const issue = error.code === 'auth' ? 'expired' : error.status === 429 ? 'cooldown' : 'error';
      return { id: row.id, usage: cached?.value ?? null, error: reason, issue };
    }
  }

  async function readModels(port, key, waitForRegistration, { cancel, diagnoseRateLimit = false } = {}) {
    const deadline = performance.now() + 10_000;
    for (;;) {
      const response = await loopbackRequest(port, '/v1/models', { key, cancel });
      const status = response.statusCode;
      if (status === 429 && diagnoseRateLimit) return { status, models: [], rateLimit: await qualityRateLimit(response) };
      const models = await modelIds(response);
      if (models.length || !waitForRegistration || status !== 200 || closing || performance.now() >= deadline) {
        return { status, models };
      }
      await delay(200);
    }
  }

  async function models(row, model, inspectDisabled = false) {
    const result = { id: row.id, status: 503, models: [] };
    const temporary = inspectDisabled && !row.enabled;
    if (temporary) await start(row, true);
    try {
      if (temporary || ready(row)) {
        Object.assign(result, await readModels(row.port, backendKey(row.id), temporary));
      }
    } catch { result.status = 502; }
    finally { if (temporary) await stop(row.id); }
    if (model !== undefined) result.modelAvailable = result.models.includes(model);
    event('models', { id: result.id, status: result.status });
    return result;
  }

  async function responsesTest(row, model) {
    if (!proxy?.listening || !ready(row)) {
      throw new AdminError(409, 'route_not_ready', '请先启动网关和选中的账号实例。');
    }
    const id = row.id;
    const path = '/v1/responses';
    const key = `probe.${randomBytes(32).toString('hex')}`;
    const body = JSON.stringify({ model, input: 'Reply with OK.', stream: true, store: false });
    probes.set(key, { id, path });
    let status;
    try {
      const incoming = await loopbackRequest(proxy.address().port, path, { key, body, timeout: 15000 });
      status = incoming.statusCode;
      if (status !== 200 || !isResponsesSse(incoming.headers['content-type'], incoming.headers['content-encoding'])) {
        incoming.resume();
        return { id, status, completed: false };
      }
      const inspector = inspectResponsesSse();
      for await (const chunk of incoming) inspector.push(chunk);
      return { id, status, ...inspector.result() };
    } catch (error) {
      return { id, status: status ?? (error.code === 'ABORT_ERR' ? 504 : 502), completed: false };
    } finally { probes.delete(key); }
  }

  // A delayed confirmation must not delete a replacement using the same alias.
  // Old consoles which promised to preserve credentials cannot confirm a purge.
  function removalToken(row, rows, revision) {
    if (!removalTokens.has(row.id)) removalTokens.set(row.id, randomBytes(16).toString('hex'));
    const scope = [removalTokens.get(row.id), revision, row.port, ...rows.filter(r => r.enabled).map(r => r.id)];
    return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  }

  async function waitUntilReleased({ id, port }) {
    // The resident pool reconciles every 10 seconds. Never signal an unknown PID.
    const deadline = performance.now() + 20000;
    for (;;) {
      const locked = lstatSync(join(root, 'accounts', id, 'lock'), { throwIfNoEntry: false });
      const free = await accountPortFree(port);
      if (!locked && free) return;
      if (performance.now() >= deadline) {
        throw new AdminError(409, 'account_busy', locked
          ? '账号已停用，但实例或授权仍未释放。请稍后重试，若由其他程序启动，请先在原处停止。'
          : '账号已停用，但端口仍被占用。请关闭占用该端口的程序后重试。');
      }
      await delay(350);
    }
  }

  async function removeAccount(row, rows, confirmation) {
    const { id } = row;
    let revision = catalogRevision(root);
    if (confirmation !== removalToken(row, rows, revision)) {
      throw new AdminError(409, 'confirm_again', '账号或号池状态已变化，请刷新页面后重新确认删除。');
    }
    try {
      removing.set(id, '正在移出号池…');
      if (row.enabled) {
        try { revision = await disableAccount(root, id, revision); }
        catch (error) {
          if (error.code === 'catalog_changed') throw error;
          throw new AdminError(409, 'disable_failed', '未能确认账号已停用，已停止删除。请刷新后重试。');
        }
      }
      const login = logins.get(id);
      if (login && activeLogin(login)) {
        removing.set(id, '正在取消授权…');
        const controller = new AbortController();
        try {
          stopLogin(login);
          const ended = await Promise.race([login.done.then(() => true), delay(6000, false, { signal: controller.signal })]);
          if (!ended) throw new Error('timeout');
        } catch {
          throw new AdminError(409, 'cancel_failed', '未能确认授权进程已结束，账号仍保留。请稍后重试。');
        } finally { controller.abort(); }
      }
      removing.set(id, '正在等待实例停止…');
      if (instances.has(id)) await stop(id);
      await waitUntilReleased(row);
      removing.set(id, '正在删除本地凭证和账号…');
      await purgeAccount(root, id, () => {
        if (readTags(root).some(t => t.members.includes(id))) {
          changeTags(root, { action: 'tag-move', tag: '', ids: [id] }, AdminError);
        }
        if (readGroups(root).some(g => g.members.includes(id))) {
          changeGroups(root, { action: 'group-move', group: '', ids: [id] }, AdminError);
        }
      }, revision);
      removalTokens.delete(id);
      desktopLaunches.delete(id);
      logins.delete(id); statistics.delete(id); usageCache.delete(id); sampling.delete(id); generations.delete(id); externals.delete(id);
      return { ids: [id] };
    } catch (error) {
      if (error instanceof AdminError) throw error;
      if (error.code === 'catalog_changed') {
        throw new AdminError(409, 'confirm_again', '账号清单已变化，已停止删除。请核对当前状态后重试。');
      }
      if (error.code === 'unknown_auth_file') {
        throw new AdminError(409, 'unknown_auth_file', '账号已停用。授权目录含无法识别的文件，已保留账号和凭证。请核对文件后重试。');
      }
      throw new AdminError(409, 'remove_failed', '删除未完成。请检查账号目录权限、占用和未知文件后重试。分组、独立密钥或凭证可能已清除。');
    } finally { removing.delete(id); }
  }

  async function continueLogin(input) {
    const { ids, action, state, callback } = input;
    const login = Array.isArray(ids) && ids.length === 1 && logins.get(ids[0]);
    if (!login?.url || login.phase !== 'running' || !state ||
        new URL(login.url).searchParams.get('state') !== state) {
      throw new AdminError(409, 'stale_login', '本次授权已结束或已更新，请刷新查看原账号。');
    }
    if (['login-default', 'login-private', 'login-incognito'].includes(action)) {
      const port = accounts().find(row => row.id === login.id)?.environment?.proxyPort;
      if (!Number.isInteger(port) || port < 1 || port > 65535 || port !== login.proxyPort) {
        throw new AdminError(409,'egress_not_bound','账号绑定已变更，请重新授权。');
      }
      const result = await openLoginWindow(login, action === 'login-private' ? 'chrome' : action === 'login-incognito' ? 'incognito' : 'default');
      if (login.url === null || logins.get(login.id) !== login) throw new AdminError(409,'stale_login','授权已结束，请刷新。');
      if (!result.opened) throw new AdminError(503,'browser_failed',result.message);
      return result;
    }
    const raw = typeof callback === 'string' ? callback.trim() : '';
    const url = URL.parse(raw);
    const q = url?.searchParams;
    if (!/^http:\/\/localhost:1455\/auth\/callback\?/i.test(raw) || /[\s#\\]/.test(raw) ||
        !url || q.has('error') || q.getAll('state').length !== 1 || q.get('state') !== state ||
        q.getAll('code').length !== 1 || !q.get('code') || /[\s\x00-\x1f\x7f]/.test(q.get('code')) ||
        (q.has('iss') && q.get('iss') !== 'https://auth.openai.com')) {
      throw new AdminError(400, 'invalid_callback', '请粘贴本次登录返回的完整 localhost 回调地址。旧链接或其他账号的链接不可用。');
    }
    // Never fetch a pasted URL. Only the CLI that holds this session's verifier receives the code.
    const stream = login.child.stdin;
    const closed = () => new AdminError(409, 'input_closed', '本次授权已无法接收回调，请刷新查看原账号。');
    if (login.inputClosed || !stream?.writable) throw closed();
    const clean = new URL(url.origin + url.pathname);
    clean.search = new URLSearchParams({ code: q.get('code'), state }).toString();
    login.url = null;
    login.message = '已提交回调，正在等待授权程序处理。';
    try {
      await new Promise((resolve, reject) => stream.end(clean.href + '\n', err => err ? reject(err) : resolve()));
    } catch {
      if (activeLogin(login)) login.message = '回调未能提交，请刷新查看授权状态。';
      throw closed();
    }
    return { submitted: true };
  }

  function desktopBusy() {
    return new AdminError(409, 'desktop_busy', '正在准备桌面窗口或处理账号授权，请等待当前操作结束后再试。');
  }

  const sameTarget = (a, b) => a?.userId === b.userId && a.subject === b.subject &&
    a.workspaceId === b.workspaceId && a.port === b.port;
  function stillBound(id, target) {
    try { return sameTarget(desktopIdentity(root, id), target); }
    catch { return false; }
  }
  function desktopStatus({ id }) {
    const job = desktopLaunches.get(id);
    if (!job) return [];
    if (job.view.phase !== 'pending' && job.view.code !== 'account_changed' && !stillBound(id, job.target)) {
      job.view = { id, target: 'desktop', attemptId: job.view.attemptId, phase: 'failed',
        code: 'account_changed', message: '账号、工作区或出口已变化，请重新选择。' };
    }
    return [job.view];
  }

  // Browser sign-in can take minutes. Publish only a safe status snapshot and
  // keep this job outside the ordinary management queue.
  async function startDesktop(input) {
    const { ids, forceLogin = false } = input;
    if (!Array.isArray(ids) || ids.length !== 1 || !validId(ids[0]) || typeof forceLogin !== 'boolean' ||
        Object.keys(input).some(key => !['action', 'ids', 'forceLogin'].includes(key))) {
      throw new AdminError(400, 'invalid_action', '请指定一个已登记的桌面账号。');
    }
    if (preparingDesktop || identityChanges || Array.from(logins.values()).some(activeLogin)) throw desktopBusy();
    const id = ids[0], row = accounts().find(account => account.id === id);
    if (!row) throw new AdminError(404, 'account_not_found', '选中的账号未登记。');
    if (!row.environment?.proxyPort) throw new AdminError(409, 'egress_not_bound', '请先为此账号绑定固定出口。');
    let target;
    try { target = desktopIdentity(root, id); }
    catch { throw new AdminError(409, 'account_not_ready', '无法核对原用户、工作区或出口，请检查该账号的授权和绑定。'); }
    const previous = desktopLaunches.get(id);
    if (forceLogin && (previous?.view.code !== 'desktop_relogin' || !sameTarget(previous.target, target))) {
      throw new AdminError(409, 'stale_login', '请先打开当前账号的独立桌面，确认需要重新登录。');
    }
    const controller = new AbortController();
    const { signal } = controller;
    const initial = {
      id, target: 'desktop', attemptId: randomBytes(16).toString('hex'), phase: 'pending',
      message: '正在准备独立桌面。如出现登录窗口，请使用该账号并选择原工作区。',
    };
    const job = { target, view: initial, controller };
    desktopLaunches.set(id, job);
    preparingDesktop = job;

    function fail(code, message) {
      if (job.view.phase !== 'pending') return;
      job.view = { ...initial, phase: 'failed', code, message };
      event('codex-desktop', { id, outcome: 'failed' });
      controller.abort();
    }
    function checkBinding() {
      if (!signal.aborted && !stillBound(id, target)) {
        fail('account_changed', '账号、工作区或出口已变化，请核对当前窗口后再试。');
      }
    }
    function ensureCurrent() {
      checkBinding();
      signal.throwIfAborted();
    }
    const monitor = setInterval(checkBinding, 1000);
    const timeout = setTimeout(() => fail('desktop_timeout', '等待独立桌面超时，请先查看本机窗口再重试。'), desktopTimeoutMs);
    job.done = (async () => {
      try {
        if (!await checkAuthorized(id, signal)) return fail('account_not_ready', '请先完成该账号的本地授权。');
        ensureCurrent();
        desktopLauncher ??= createDesktopLauncher({ root });
        const result = await desktopLauncher.launch({ id, ...target, forceLogin, signal, ensureCurrent });
        ensureCurrent();
        if (result?.requested !== true) throw Error('Missing launch acknowledgement');
        const alreadyRunning = result.alreadyRunning === true;
        job.view = { ...initial, phase: 'requested', alreadyRunning,
          message: alreadyRunning ? '该账号的独立桌面已在运行，请查看本机窗口。' : '已发送独立桌面启动请求，请查看本机窗口。' };
        event('codex-desktop', { id, outcome: 'requested' });
      } catch (error) {
        if (error instanceof DesktopError) fail(error.code, error.message);
        else fail('launch_failed', '未能确认独立桌面启动，请查看本机窗口和账号绑定。');
      } finally {
        clearInterval(monitor);
        clearTimeout(timeout);
        preparingDesktop = undefined;
      }
    })();
    return initial;
  }

  async function launchCli(row) {
    const target = 'cli';
    const { id } = row, revision = catalogRevision(root);
    if (!row.enabled || !await checkAuthorized(id)) throw new AdminError(409, 'account_not_ready', '请先授权并启用此账号。');
    if (!row.environment?.proxyPort) throw new AdminError(409, 'egress_not_bound', '此账号未绑定固定出口，请检查代理配置。');
    const unavailable = () => new AdminError(409, 'route_not_ready', '未能确认此账号的固定模型路由。请检查网关、账号实例及出口；若网关未升级，请重启网关。');
    const port = proxy?.address()?.port ?? gatewayPort;
    const key = launch.issue(id, now());
    async function checkedList(path) {
      const nonce = randomBytes(16).toString('hex');
      const response = await loopbackRequest(port, path, { key: launch.issue(id, now(), true), extraHeaders: { 'x-uma-launch-id': id, 'x-uma-challenge': nonce } });
      const proof = launch.proof(id, nonce);
      if (!proof || response.headers['x-uma-proof'] !== proof) { response.destroy(); throw unavailable(); }
      return response;
    }
    let models, catalog;
    try {
      models = await modelIds(await checkedList('/v1/models'));
      if (models.length) {
        const native = await modelPayload(await checkedList('/v1/models/catalog/codex'), 8 * 1024 * 1024);
        const allowed = new Set(models);
        catalog = native.models.filter(row => allowed.delete(row?.slug));
        models = catalog.map(row => row.slug);
      }
    } catch { throw unavailable(); }
    if (!models.length || revision !== catalogRevision(root) || closing) throw unavailable();
    try { await openCodex({ root, id, target, key, port, model: models[0], catalog }); }
    catch (error) {
      const reason = error instanceof LaunchError ? error : new LaunchError('launch_failed');
      throw new AdminError(409, reason.code, reason.message);
    }
    event('codex-' + target, { id, outcome: 'requested' });
    return { id, target, requested: true };
  }

  async function perform(input) {
    const { action, model, enabled } = input ?? {};
    if (action === 'set-team-fast') {
      if (typeof enabled !== 'boolean' || Object.keys(input).some(field => !['action', 'enabled'].includes(field))) {
        throw new AdminError(400, 'invalid_action', 'Fast 设置无效。');
      }
      return setTeamFast(root, accounts(), enabled);
    }
    if (action === 'import-sub2api' || (action === 'workspace-list' && input.account)) {
      throw new AdminError(410, 'import_disabled', 'Sub2API 导入已关闭。');
    }
    if (['workspace-list','workspace-switch'].includes(action)) {
      const preview = action === 'workspace-list';
      const select = (record, environment) => verifyWorkspace(record,environment,preview ? undefined : (input.workspaceId ?? ''));
      try {
        const id = input.id;
        if (!validId(id) || !accounts().some(row=>row.id===id)) throw new AdminError(404,'account_not_found','账号未登记。');
        if (!preview && (instances.has(id) || activeLogin(logins.get(id) ?? {}))) throw new WorkspaceError('请先停止账号实例和授权。');
        const result = await existingWorkspace(root,id,select,preview);
        if (!preview) {
          desktopLaunches.delete(id);
          usageCache.delete(id);
          sampling.delete(id);
        }
        return result;
      } catch (error) {
        if (action === 'workspace-switch' && error instanceof WorkspaceError && error.target) {
          return onboard([input.id], new Map(accounts().map(row => [row.id, row])), 'renew', error.target, input.browser);
        }
        if (error instanceof WorkspaceError || error instanceof ExitError) throw new AdminError(409,'workspace_failed',error.message);
        throw error;
      }
    }
    const allowEmpty = ['tag-create','tag-rename','tag-delete','group-create', 'group-rename', 'group-delete', 'set-failover', 'onboard', 'key-create', 'key-revoke'].includes(action);
    const ids = input?.ids === undefined && allowEmpty ? [] : input?.ids;
    const gatewayAction = action === 'gateway-start' || action === 'gateway-stop';
    const codex = action === 'codex-cli';
    const single = codex || ['recover-model', 'authorize', 'reauthorize', 'login', 'responses-test', 'quality-test', 'quality-result', 'quality-release', 'remove'].includes(action);
    if (!actions.has(action) || !Array.isArray(ids) || ids.length > 100 || !ids.every(validId) ||
        (codex && Object.keys(input).some(field => field !== 'action' && field !== 'ids')) ||
        (action === 'reauthorize' && (Object.keys(input).some(field => !['action', 'ids', 'browser'].includes(field)) ||
          (Object.hasOwn(input, 'browser') && !['default', 'chrome', 'incognito'].includes(input.browser)))) ||
        new Set(ids).size !== ids.length || ((gatewayAction || action === 'set-failover') && ids.length !== 0) ||
        (!gatewayAction && !allowEmpty && ids.length === 0) || (single && ids.length !== 1) ||
        (action === 'onboard' && ids.length > 1) || (action === 'set-failover' && typeof enabled !== 'boolean') ||
        (model !== undefined && (typeof model !== 'string' || !modelPattern.test(model))) ||
        (action === 'quality-release' && (model === undefined || typeof input.version !== 'string' || !/^[a-f\d-]{36}$/.test(input.version))) ||
        (['responses-test', 'recover-model'].includes(action) && model === undefined)) {
      throw new AdminError(400, 'invalid_action', '操作、账号列表或模型无效。');
    }
    if (gatewayAction) {
      if (action === 'gateway-start') await startGateway();
      else await stopGateway();
      return { running: Boolean(proxy?.listening) };
    }
    if (action === 'set-failover') {
      failover = enabled;
      event(action, { enabled });
      return { enabled };
    }
    if (action === 'key-create' && ids.length === 0) {
      return { keys: [poolKeys.create('pool')] };
    }
    if (action === 'key-revoke' && ids.length === 0) {
      poolKeys.revoke('pool');
      return { ids };
    }
    const byId = new Map(accounts().map(row => [row.id, row]));
    if (action === 'onboard') return onboard(ids, byId, undefined, undefined, input.browser);
    if (action === 'add') {
      if (ids.some(id => byId.has(id))) throw new AdminError(409, 'already_registered', '账号已登记。');
    } else if (ids.some(id => !byId.has(id) && !(residentPool && action === 'stop' && instances.has(id)))) {
      throw new AdminError(404, 'account_not_found', '选中的账号未登记。');
    }
    if (['enable', 'usage'].includes(action) && ids.some(id => {
      const login = logins.get(id);
      return login?.attemptId && activeLogin(login);
    })) throw new AdminError(409, 'login_in_progress', '请等待重新授权结束后再启用或查询额度。');
    if (codex) return launchCli(byId.get(ids[0]));
    if (action === 'recover-model') {
      const id = ids[0];
      if (!byId.get(id).enabled || activeLogin(logins.get(id) ?? {}) || !await checkAuthorized(id)) {
        throw new AdminError(409, 'account_unavailable', '请先启用账号并完成授权。');
      }
      let result;
      try {
        result = proxy?.listening ? await proxy.recoverModel(id, model) : await requestRecovery(root, id, model);
      } catch {
        throw new AdminError(503, 'recovery_unavailable', '无法取得复测结果，请刷新状态并确认常驻网关已更新。');
      }
      if (result?.restored !== true) throw new AdminError(409, 'recovery_failed', result?.message || '未能确认恢复。');
      event(action, { id, model, outcome: 'ok' });
      return { id, model, restored: true };
    }
    if (action === 'quality-release') {
      if (!health.releaseQuality(ids[0], model, input.version)) throw new AdminError(409, 'review_stale', '隔离记录已变化或无法提交，请刷新后重新核查。');
      event(action, { id: ids[0], model, outcome: 'ok' });
      return { ids, model };
    }
    if (action === 'quality-result') return qualityFile(root, ids[0], 'result');
    if (action === 'quality-test') {
      const cancel = cancelQuality.signal;
      if (cancel.aborted) throw new AdminError(503, 'admin_stopping', '管理服务正在停止。');
      const id = ids[0];
      const row = byId.get(id), diagnostic = !row.enabled;
      const external = !diagnostic && !proxy?.listening;
      if (external && !await probeGateway()) throw new AdminError(409, 'route_not_ready', '请启动网关。');
      const routing = external ? await readPoolStatus(root) : routingStatus();
      if (!routing || routing.storageOK === false) throw new AdminError(503, 'quality_health_unavailable', '无法确认网关健康状态，本次未发题，请稍后重试。');
      const fault = routing.faults.find(f => f.id === id && f.model === requiredQualityModel &&
        f.reason === 'overload' && (f.probing || f.until > now()));
      if (fault) throw new AdminError(409, 'quality_model_cooling',
        `${requiredQualityModel} 上游过载，${fault.probing ? '正在复测，请等待复测结束' : '请在冷却结束后先复测恢复'}。本次未发题、未评分。`);
      const owner = routingIdentity(root,id);
      let port, key, cleanup;
      if (diagnostic) {
        await refreshExternals([row]);
        await start(row, true);
        port = row.port;
        cleanup = () => stop(id);
      } else {
        port = proxy?.address()?.port ?? gatewayPort;
        key = 'quality.'+randomBytes(32).toString('hex');
        cleanup = publishProbe(root,key,id,now()+7*60000);
      }
      try {
        if (diagnostic) key = backendKey(id);
        const { status: catalogStatus, models: available, rateLimit } = await readModels(port, key, diagnostic, { cancel, diagnoseRateLimit: true });
        if (rateLimit) throw new AdminError(429, 'quality_catalog_unavailable', rateLimit.error, rateLimit.retryAfter);
        if (catalogStatus !== 200) throw new AdminError(502, 'quality_catalog_unavailable',
          `账号模型目录查询失败（HTTP ${catalogStatus}），无法判断模型是否可用。本次未发题、未评分。`);
        const chosen = qualityModel(available);
        if (!chosen) throw new AdminError(409, 'quality_model_unavailable',
          `当前账号的模型目录中没有 ${requiredQualityModel}，未发送题目，未更新评分或静默状态。`);
        const path = '/v1/responses';
        const send = (body, timeout) => loopbackRequest(port, path, { key, body, timeout, cancel });
        const first = await answer(send, chosen, questions[0], 150_000, 8192);
        if (first.error) throw new AdminError(first.status === 429 ? 429 : 502, 'quality_request_failed', first.error, first.retryAfter);
        const raw = first.text?.trim();
        const grade = !raw || !/^[+-]?[0-9]+$/.test(raw) ? '未判定' : /^\+?0*21$/.test(raw) ? '通过' : '未通过';
        if (owner !== routingIdentity(root,id)) throw new AdminError(409, 'quality_account_changed', '账号或工作区已变化，请重新评测。');
        const at = now();
        // Manual single-account grading is diagnostic only. Do not create,
        // extend or clear a previously recorded operational restriction.
        const prior = qualityFile(root, id, 'status');
        const retain = prior?.until > at && (!prior.owner || !owner || prior.owner === owner);
        const restrictionOwner = retain ? prior.owner : owner;
        const status = { at, model: chosen, grade, ...(retain && { until: prior.until }), ...(restrictionOwner && { owner: restrictionOwner }) };
        qualityFile(root, id, 'status', status);
        const result = { ...status, first, second: { error: '未执行动画评测' } };
        qualityFile(root, id, 'result', result);
        if (!cancel.aborted) {
          result.second = await answer(send, chosen, questions[1], 180_000, 8192);
          if (!cancel.aborted && owner === routingIdentity(root,id)) qualityFile(root, id, 'result', result);
        }
        return result;
      } finally { await cleanup(); }
    }
    if (action === 'reauthorize') return onboard(ids, byId, 'renew', undefined, input.browser);
    if (action === 'authorize') return onboard(ids, byId, workspaceIssue(join(root,'accounts',ids[0])) ? 'renew' : 'existing', undefined, input.browser);
    if (action.startsWith('tag-')) return changeTags(root, { ...input, ids }, AdminError);
    if (action.startsWith('group-')) return changeGroups(root, { ...input, ids }, AdminError);
    if (action === 'remove') return removeAccount(byId.get(ids[0]), [...byId.values()], input.confirmation);
    if (['add', 'enable', 'disable'].includes(action)) {
      if (!await changeAccounts(action, ids)) {
        throw new AdminError(409, 'account_change_failed', '账号操作失败。请检查本地授权和账号清单。');
      }
    } else if (action === 'login') {
      if (Array.from(logins.values()).some(activeLogin)) {
        throw new AdminError(409, 'login_in_progress', '已有 OAuth 登录正在使用本机回调端口。');
      }
      if (instances.has(ids[0])) throw new AdminError(409, 'instance_busy', '请先停止账号实例再授权。');
      const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
      return { commands: ids.map(id => ({ id, command: `node ${quote(accountsCli)} --root ${quote(root)} login ${id}` })) };
    } else if (action === 'start' || action === 'stop') {
      for (const id of ids) {
        if (action === 'start') await start(byId.get(id));
        else await stop(id);
        event(action, { id, outcome: 'ok' });
      }
      return { ids };
    } else if (action === 'key-create') {
      if (ids.length !== 1) throw new AdminError(400, 'single_key_required', '每次只签发一个账号的密钥。');
      return { keys: ids.map(id => keys.create(id)) };
    } else if (action === 'key-revoke') {
      for (const id of ids) keys.revoke(id);
    } else if (action === 'models' || action === 'test') {
      await refreshExternals(ids.map(id => byId.get(id)));
      const results = [];
      for (const id of ids) results.push(await models(byId.get(id), model, action === 'models'));
      return { results };
    } else if (action === 'responses-test') {
      await refreshExternals([byId.get(ids[0])]);
      return responsesTest(byId.get(ids[0]), model);
    } else if (action === 'usage') {
      const results = [];
      for (const id of ids) results.push(await usage(byId.get(id)));
      return { results };
    }
    return { ids };
  }

  return {
    async quotaCycles(id) {
      if (!validId(id)) throw new AdminError(400, 'invalid_account', '账号格式无效。');
      if (!accounts().some(row => row.id === id)) throw new AdminError(404, 'account_not_found', '账号未登记。');
      const owner = routingIdentity(root,id);
      if (!owner) return { cycles: [] };
      try {
        const result = await getHistory().quotaCycles(id, owner);
        return owner === routingIdentity(root,id) ? result : { cycles: [] };
      } catch { throw new AdminError(503, 'history_unavailable', '无法读取本地额度周期。'); }
    },
    async dashboard(filters) {
      try { return await getHistory().query(filters); }
      catch { throw new AdminError(503, 'history_unavailable', '无法读取本地调用历史。请检查 Node.js 的 SQLite 支持和状态目录权限，再刷新。'); }
    },
    removalProgress() { return Object.fromEntries(removing); },
    async state() {
      const revision = catalogRevision(root);
      const rows = accounts();
      const externalGateway = proxy?.listening ? false : await probeGateway();
      const routing = externalGateway ? await readPoolStatus(root) : routingStatus();
      if (externalGateway && routing) {
        externals.clear();
        for (const id of routing.running) externals.add(id);
      } else await refreshExternals(rows);
      let quotaState;
      try { quotaState = availability.snapshot(); }
      catch { quotaState = null; }
      const result = [];
      // Bound subprocess fan-out and avoid probing the network for authorization state.
      for (let offset = 0; offset < rows.length; offset += 8) {
        result.push(...await Promise.all(rows.slice(offset, offset + 8).map(async row => {
          const workspaceError = workspaceIssue(join(root, 'accounts', row.id));
          const authorized = !workspaceError && await checkAuthorized(row.id);
          const external = externals.has(row.id);
          // The resident gateway and console have separate in-memory readings.
          if (externalGateway && external && authorized && row.enabled) forecast(row);
          const owned = instances.get(row.id)?.phase ?? (external ? 'running' : 'stopped');
          const faults = routing?.faults.filter(f => f.id === row.id) ?? [];
          let recoveryLimit;
          if (faults.some(f => f.model)) {
            try { recoveryLimit = tagPolicy(root, now).snapshot().restriction(row.id); }
            catch { recoveryLimit = { message: '无法读取标签限制，请刷新后重试', until: null }; }
          }
          const blocked = faults.filter(f => f.probing || f.until === null || f.until > now());
          const { quality, qualityError } = qualityStatus(row.id);
          let qualityResult, resultError;
          if (quality) {
            try { qualityResult = qualityFile(root,row.id,'result'); }
            catch { resultError = '无法读取质量测试详情。'; }
          }
          const owner = authorized ? routingIdentity(root, row.id) : null;
          const exhausted = quotaState?.get(row.id)?.get(owner);
          let state = 'ready';
          if (!authorized) state = 'unauthorized';
          else if (!row.enabled || owned !== 'running') state = 'stopped';
          else if (!routing || routing.storageOK === false || !quotaState) state = 'unknown';
          else if (blocked.some(f => f.reason === 'auth' && f.until === null)) state = 'expired';
          else if (exhausted || qualityRestricted(row.id, quality) || blocked.some(f => !f.model)) state = 'cooldown';
          else if (qualityError) state = 'unknown';
          else if (blocked.length) state = 'partial';
          else if (faults.length) state = 'recovering';
          const accountFault = faults.find(f => !f.model);
          const cooldownUntil = accountFault?.until == null ? null : new Date(accountFault.until).toISOString();
          let email;
          if (authorized) {
            // A missing local email is normal for some login formats. Never expose credentials.
            try { email = readCredential(root, row.id).email; }
            catch { email = null; }
          }
          return { id: row.id, port: row.port, removalToken: removalToken(row, rows, revision), removing: removing.get(row.id), enabled: row.enabled, authorized, instance: owned,
            ...(workspaceError && { workspaceError }), ...(email && { email }),
            external, state, faults, ...(recoveryLimit && { recoveryLimit }), ...(quality && {quality}), ...(qualityResult && {qualityResult}),
            ...((qualityError || resultError) && { qualityError: qualityError || resultError }),
            stats: { ...(statistics.get(row.id) ?? emptyStats()), cooldownUntil }, usage: authorized ? currentUsage(row.id, owner)?.value ?? null : null };
        })));
      }
      return {
        groups: readGroups(root), tags: readTags(root), accounts: result,
        desktopLaunches: rows.flatMap(desktopStatus),
        gateway: { running: Boolean(proxy?.listening) || externalGateway, port: proxy?.address()?.port ?? gatewayPort,
          external: externalGateway },
        events: [...events, ...(root === defaultRoot ? umaStatus() : [])], keys: keys.metadata(rows.map(row => row.id)),
        logins: Array.from(logins.values(), loginView), poolKey: { exists: poolKeys.metadata(['pool']).length > 0 }, failover: routing?.failover ?? false,
      };
    },
    action(input) {
      // Continue an existing login even while an unrelated operation is queued or a restart is waiting.
      if (!closing && input?.action === 'cancel-reauthorize') return cancelReauthorization(input);
      if (!closing && ['login-default', 'login-private', 'login-incognito', 'login-callback'].includes(input?.action)) return continueLogin(input);
      if (draining || closing) throw new AdminError(503, 'admin_stopping', '管理服务正在停止。');
      const action = input?.action;
      const ids = ['codex-desktop', 'workspace-list', 'workspace-switch'].includes(action)
        ? [input.id] : Array.isArray(input?.ids) && input.ids.length <= 100 ? input.ids.filter(validId) : [];
      const registeredWorkspaceRead = action === 'workspace-list' && !input.account && validId(input.id);
      const accountRead = (accountReadActions.has(action) && ids.length > 0) || registeredWorkspaceRead;
      if (ids.some(id => accountReads.has(id)) ||
          (['gateway-start', 'gateway-stop'].includes(action) && [...accountReads.values()].some(read => read.usesGateway))) {
        throw new AdminError(409, 'testing', '相关账号操作尚未完成，请稍后重试。');
      }
      if (action === 'codex-desktop') return startDesktop(input);
      const changesIdentity = ['onboard', 'authorize', 'login', 'reauthorize', 'workspace-switch', 'remove'].includes(input?.action);
      const affectsDesktop = input?.action === 'workspace-switch' ? input.id === preparingDesktop?.view.id
        : input?.action === 'remove' ? input.ids?.[0] === preparingDesktop?.view.id : changesIdentity;
      if (affectsDesktop && preparingDesktop) return Promise.reject(desktopBusy());
      const renew = input?.action === 'reauthorize';
      if (renew && (renewalQueued || Array.from(logins.values()).some(activeLogin))) {
        return Promise.reject(new AdminError(409, 'login_in_progress', '已有授权请求，请等待本次授权结束。'));
      }
      if (renew) renewalQueued = true;
      if (changesIdentity) identityChanges++;
      const next = pending.then(async () => {
        try {
          const details = await perform(input);
          if (['add', 'enable', 'disable', 'login', 'key-create', 'key-revoke', 'gateway-start', 'gateway-stop'].includes(input.action)) {
            const { action, ids = [] } = input;
            if (!ids.length) event(action, { outcome: 'ok' });
            for (const id of ids) event(action, { id, outcome: 'ok' });
          }
          return details;
        } catch (error) {
          if (actions.has(input?.action)) event(input.action, { outcome: 'failed' });
          throw error;
        } finally {
          if (renew) renewalQueued = false;
          if (changesIdentity) identityChanges--;
        }
      });
      if (accountRead) {
        // Start after previously queued mutations have finished. Retain the
        // account reservation until the task has finished its cleanup.
        const read = { done: next, usesGateway: ['quality-test', 'recover-model', 'responses-test'].includes(action) };
        for (const id of ids) accountReads.set(id, read);
        const release = () => { for (const id of ids) accountReads.delete(id); };
        next.then(release, release);
      } else pending = next.catch(() => {});
      return next;
    },
    async finishLogins() {
      // An accepted action can still be registering its login. Let it publish
      // the URL and keep the callback alive until the CLI finishes or times out.
      draining = true;
      cancelQuality.abort();
      await pending;
      await Promise.allSettled([...accountReads.values()].map(read => read.done));
      await Promise.all(Array.from(logins.values(), login => login.done));
    },
    async close() {
      closing = true;
      cancelQuality.abort();
      preparingDesktop?.controller.abort();
      for (const login of logins.values()) if (activeLogin(login)) stopLogin(login);
      await desktopLauncher?.close();
      await preparingDesktop?.done;
      await pending;
      await Promise.allSettled([...accountReads.values()].map(read => read.done));
      await stopGateway();
      try {
        await Promise.all([...instances.keys()].map(stop));
        await Promise.all(Array.from(logins.values(), login => login.done));
      } finally {
        await history?.close().catch(() => event('history-close-failed'));
      }
    },
  };
}
