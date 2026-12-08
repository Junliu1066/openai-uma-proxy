import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { openPrivateLogin } from './private-login.mjs';

const failed = () => new Error('官方登录未完成或无法核对身份。');
export class DesktopLoginExpired extends Error {}
function validLogin(result) {
  const url = new URL(result.authUrl);
  if (result.type !== 'chatgpt' || !result.loginId || url.origin !== 'https://auth.openai.com' ||
      url.pathname !== '/oauth/authorize' || url.username || url.password || url.hash ||
      !url.searchParams.get('state') || url.searchParams.has('code') || url.searchParams.has('access_token')) throw failed();
  return url.href;
}

// A fresh stdio child is the sole writer of the candidate directory. There is
// no socket discovery, desktop attachment, inherited user environment or RPC
// forwarding. The parent waits for child exit even on cancellation.
export async function officialLogin({ binary, signal, first, port, settings, refreshToken = false, ensureCurrent = () => {} }, {
  run = spawn, browser = openPrivateLogin, timeout = 300000,
} = {}) {
  if (!isAbsolute(binary) || signal?.aborted) throw failed();
  const controller = new AbortController();
  const child = run(binary, ['app-server', '-c', 'cli_auth_credentials_store="file"', '-c', 'mcp_oauth_credentials_store="file"'], {
    env: settings.env, cwd: settings.cwd, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const ended = new Promise(resolve => child.once('close', resolve));
  const pending = new Map(), completions = new Map();
  let next = 0, buffer = '', window, killTimer;
  function stop() {
    if (controller.signal.aborted) return;
    controller.abort();
    for (const wait of [...pending.values(), ...completions.values()]) wait.reject(failed());
    child.stdin.end();
    if (child.pid && child.exitCode == null && child.signalCode == null) {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
      }, 2000);
    }
  }
  signal?.addEventListener('abort', stop);
  const timer = setTimeout(stop, timeout);
  child.on('error', stop);
  child.once('close', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (controller.signal.aborted) return;
    buffer += chunk;
    if (buffer.length > 1024 * 1024) return stop();
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n');
      let msg;
      try { msg = JSON.parse(buffer.slice(0, end)); } catch { return stop(); }
      buffer = buffer.slice(end + 1);
      if (msg?.method === 'account/login/completed' && typeof msg.params?.loginId === 'string') {
        const id = msg.params.loginId;
        if (completions.size >= 8) return stop();
        if (!completions.has(id)) completions.set(id, Promise.withResolvers());
        completions.get(id).resolve(msg.params.success === true);
      } else if (!msg?.method && pending.has(msg?.id)) {
        const wait = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          const authFailure = /\b(invalid_grant|refresh_token_(?:reused|expired|revoked)|token_(?:expired|revoked|invalidated))\b|please (?:log|sign) in again/i;
          wait.reject(!first && authFailure.test(JSON.stringify(msg.error)) ? new DesktopLoginExpired() : failed());
        }
        else wait.resolve(msg.result);
      }
    }
  });
  function send(message) {
    if (controller.signal.aborted) throw failed();
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  function request(method, params) {
    if (controller.signal.aborted) throw failed();
    const id = ++next, wait = Promise.withResolvers();
    pending.set(id, wait);
    send({ id, method, params });
    return wait.promise;
  }
  try {
    await request('initialize', { clientInfo: { name: 'uma_desktop', title: 'UMA Desktop', version: '1' },
      capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    if (first) {
      const login = await request('account/login/start', { type: 'chatgpt' });
      ensureCurrent();
      window = browser(validLogin(login), port, controller.signal, {
        temp: settings.env.TMPDIR,
        find: () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        run: (path, args, options) => spawn(path, [...args, '--use-mock-keychain'], { ...options, env: settings.env }),
      });
      const closed = window.closed.then(() => false, () => false);
      if (!await window.ready || controller.signal.aborted) throw failed();
      if (!completions.has(login.loginId)) completions.set(login.loginId, Promise.withResolvers());
      if (!await Promise.race([completions.get(login.loginId).promise, closed])) throw failed();
    }
    const info = await request('account/read', { refreshToken });
    if (!first && info?.account === null) throw new DesktopLoginExpired();
    if (info?.account?.type !== 'chatgpt' || !info.userId) throw failed();
    let workspaceId = info.workspaceRouting?.chatgptAccountId;
    if (!workspaceId) {
      const list = await request('accountSession/list', { refreshWorkspaceMetadata: false });
      const selected = list.sessions?.filter(s => s.sessionId === list.activeSessionId);
      if (!list.activeSessionId || selected?.length !== 1) throw failed();
      workspaceId = selected[0].selectedWorkspaceAccountId;
    }
    if (!workspaceId || controller.signal.aborted) throw failed();
    return { userId: info.userId, workspaceId };
  } catch (error) {
    if (error instanceof DesktopLoginExpired) throw error;
    throw failed();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    stop();
    await ended;
    clearTimeout(killTimer);
    await window?.closed;
  }
}
