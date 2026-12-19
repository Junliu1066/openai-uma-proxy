import { beginReauthorization } from '../pool/account-authorization.mjs';
import { ReauthorizationError } from '../pool/account-identity.mjs';
import { catalogRevision } from '../pool/account-catalog.mjs';
import { workspaceIssue } from '../pool/workspace-identity.mjs';
import { AdminError } from '../runtime/error.mjs';
import { showLoginBrowser } from './account-browser.mjs';
import { WorkspaceError } from './workspaces.mjs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const activeLogin = login => login.phase === 'starting' || login.phase === 'running';
export const loginView = ({ id, url, phase, message, attemptId }) => ({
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

export function createAuthorization({ root, accounts, checkAuthorized, instances, logins, event, lifecycle,
  startLogin, startReauthorization, accountPortFree, openIncognito, openBrowser, openDefaultBrowser,
  verifyWorkspace, changeAccounts, quotaReader, removalTokens }) {
  function stopLogin(login) {
    login.canceled = true;
    if (login.attemptId) {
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
    if (lifecycle.closing) throw new AdminError(503, 'admin_stopping', '管理服务正在停止。');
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
        if (lifecycle.closing) throw new AdminError(503, 'admin_stopping', '管理服务正在停止。');
        proxyPort = replacement.proxyPort;
        child = startReauthorization(id);
      } catch (error) {
        replacement?.release();
        if (error instanceof AdminError) throw error;
        if (error instanceof ReauthorizationError && ['unresolved_limit', 'health_unavailable'].includes(error.code)) {
          throw new AdminError(error.code === 'health_unavailable' ? 503 : 409, error.code, error.message);
        }
        throw new AdminError(409, 'reauthorization_failed', error instanceof ReauthorizationError
          ? error.message : '无法安全开始重新授权，请检查原授权、账号目录和出口。');
      }
    } else child = startLogin(id);
    const login = { id, child, proxyPort, phase: 'starting', url: null, revision: catalogRevision(root) };
    if (renew) login.attemptId = randomBytes(16).toString('hex');
    // A callback can win the race and close stdin while a manual submission is pending.
    child.stdin?.on('error', () => { login.inputClosed = true; });
    logins.set(id, login);
    const { promise: announced, resolve: announce } = Promise.withResolvers();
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
      if (lifecycle.closing || login.phase !== 'starting') return;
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
            await replacement.replace(verifyWorkspace, () => login.canceled || lifecycle.closing);
          }
        } catch (error) {
          failure = error instanceof ReauthorizationError || error instanceof WorkspaceError
            ? error.message : '无法安全核对或保存新授权。';
        } finally {
          const replaced = replacement.committed;
          if (replaced) {
            quotaReader.invalidate(id);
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
          // A later explicit disable takes precedence even while local checks
          // are running. The CLI also compares the revision under the write lock.
          if (!login.keepDisabled && !login.canceled && login.revision === catalogRevision(root)) {
            login.enabling = Promise.resolve(changeAccounts('enable', [id], login.revision));
            const enabled = await login.enabling;
            login.message = enabled ? '手动授权完成，账号已入池。' : '已授权，入池失败。请在账号管理中重试启用。';
          } else login.message = '授权完成，保留当前启用设置。';
          if (login.keepDisabled) login.message = '授权完成，保留当前启用设置。';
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
  function cancelAll() {
    for (const login of logins.values()) if (activeLogin(login)) stopLogin(login);
  }
  const wait = () => Promise.all(Array.from(logins.values(), login => login.done));
  return { stopLogin, cancelReauthorization, continueLogin, onboard, cancelAll, wait };
}
