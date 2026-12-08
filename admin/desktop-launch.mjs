import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validId } from '../pool/accounts.mjs';
import { officialLogin, DesktopLoginExpired } from './desktop-official.mjs';
import { launchSettings, subject } from './desktop-settings.mjs';
import { installed, localProxy, startDesktop, processState } from './desktop-macos.mjs';

const messages = {
  desktop_unavailable: '未找到签名可信且支持独立目录的 ChatGPT 或 Codex 桌面版。',
  desktop_busy: '正在准备桌面或浏览器授权，请等待本次操作结束。',
  desktop_changed: '账号、出口或授权已变化，请刷新后重试。',
  desktop_cancelled: '已取消准备。已启动的桌面进程不会被关闭。',
  desktop_proxy: '账号绑定的本机代理无法连接，请检查后重试。',
  desktop_identity: '桌面用户或工作区与目标不一致，或缺少核对信息。未打开新窗口。',
  desktop_login: '官方登录未完成。请检查网络、Chrome、授权账号和工作区后重试。',
  desktop_relogin: '桌面独立授权已失效，请重新登录桌面账号。',
  desktop_running: '该账号的桌面进程仍在运行。请先退出该独立客户端再重试。',
  desktop_unknown: '无法确认独立桌面进程状态。请查看已有窗口，未重复启动。',
  desktop_storage: '独立桌面目录、配置或授权文件不可安全使用，请检查后重试。',
  desktop_parser: '无法使用 Python 3.11 或更高版本的 tomllib 检查桌面配置，已停止启动。',
  desktop_config: '桌面配置格式无效，或更改了官方身份、凭证存储或请求地址。已保留原配置。',
  desktop_failed: '独立桌面启动失败，请检查客户端和账号代理后重试。',
};
export class DesktopError extends Error {
  constructor(code) { super(messages[code] ?? messages.desktop_failed); this.code = code; }
}
const fail = code => { throw new DesktopError(code); };
const privateFile = { flag: 'wx', mode: 0o600 };
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.|:@-]{1,192}$/.test(value);
async function inspect(path, directory) {
  const st = await lstat(path);
  if (st.uid !== process.getuid() || (st.mode & 0o077) ||
      !(directory ? st.isDirectory() : st.isFile() && st.nlink === 1 && st.size < 1048576)) fail('desktop_storage');
  return st;
}
async function directory(path) {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  await inspect(path, true);
  return path;
}
async function read(path) {
  try { await inspect(path, false); return await readFile(path, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function publish(path, text, guard) {
  const tmp = path + '.' + randomUUID();
  await writeFile(tmp, text, privateFile);
  try { guard(); await rename(tmp, path); }
  finally { await rm(tmp, { force: true }); }
}
async function lock(path) {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (e) { if (e.code === 'EEXIST') fail('desktop_busy'); throw e; }
  const owned = await inspect(path, true);
  return async () => {
    const now = await inspect(path, true);
    if (now.dev !== owned.dev || now.ino !== owned.ino) fail('desktop_storage');
    await rmdir(path);
  };
}
function verifyFile(raw, target) {
  try { subject(raw, target); }
  catch { fail('desktop_identity'); }
  const token = JSON.parse(raw).tokens.access_token;
  const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  return Number.isFinite(exp) && exp * 1000 <= Date.now();
}
function configuration(workspaceId) {
  return ['cli_auth_credentials_store = "file"', 'mcp_oauth_credentials_store = "file"',
    'forced_login_method = "chatgpt"', 'forced_chatgpt_workspace_id = ' + JSON.stringify(workspaceId)];
}
// Keep the full TOML and any private project settings out of arguments, logs
// and parser output. Check profiles too, so switching one cannot redirect auth.
const policy = `
import sys, json, tomllib
def allowed():
    text, workspace = json.load(sys.stdin)
    doc = tomllib.loads(text)
    required = dict(cli_auth_credentials_store="file", mcp_oauth_credentials_store="file",
                    forced_login_method="chatgpt", forced_chatgpt_workspace_id=workspace)
    if any(doc.get(k) != v for k, v in required.items()):
        return False
    profiles = doc.get("profiles", {})
    if not isinstance(profiles, dict):
        return False
    for section in (doc, *profiles.values()):
        if not isinstance(section, dict) or any(section.get(k, v) != v for k, v in required.items()):
            return False
        if section.get("model_provider", "openai") != "openai" or section.get("model_providers"):
            return False
        if any(k.endswith("_base_url") or k in ("api_base", "auth_mode", "login_issuer") for k in section):
            return False
    return True
try:
    print("allow" if allowed() else "deny")
except (ValueError, TypeError, RecursionError):
    print("deny")
`;
export async function checkDesktopConfig(text, workspaceId, execute = execFile) {
  for (const python of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']) {
    const answer = await new Promise(resolve => {
      const child = execute(python, ['-I', '-B', '-S', '-X', 'utf8', '-c', policy], {
        timeout: 4000, maxBuffer: 4096, env: { PATH: '/usr/bin:/bin' },
      }, (error, stdout) => resolve(error ? '' : stdout.trim()));
      child.stdin?.on('error', () => resolve(''));
      child.stdin?.end(JSON.stringify([text, workspaceId]));
    });
    if (answer === 'allow') return;
    if (answer === 'deny') fail('desktop_config');
  }
  fail('desktop_parser');
}
async function configure(home, workspaceId, create = true) {
  const path = join(home, 'config.toml'), expected = configuration(workspaceId);
  const old = await read(path);
  if (old === null && !create) fail('desktop_config');
  const text = old ?? expected.join('\n') + '\n';
  await checkDesktopConfig(text, workspaceId);
  if (old === null) await writeFile(path, text, privateFile);
}

export function createDesktopLauncher({ root, find = installed, authenticate = officialLogin,
  checkProxy = localProxy, start = startDesktop, state = processState, waitMs = 15000 }) {
  const closing = new AbortController();
  let pending;

  async function prepare(target) {
    const { id, userId, workspaceId, port, forceLogin = false, ensureCurrent = () => {} } = target;
    if (!validId(id) || !identifier(userId) || !identifier(workspaceId) || !Number.isInteger(port) || port < 1 || port > 65535) {
      fail('desktop_identity');
    }
    const signal = AbortSignal.any([closing.signal, ...(target.signal ? [target.signal] : [])]);
    const guard = () => {
      if (signal.aborted) fail('desktop_cancelled');
      try { ensureCurrent(); } catch { fail('desktop_changed'); }
    };
    guard();
    const client = await find().catch(() => fail('desktop_unavailable'));
    guard();
    await inspect(root, true);
    const base = await directory(join(root, 'desktop-profiles'));
    const key = createHash('sha256').update(JSON.stringify([userId, workspaceId, target.subject ?? null])).digest('hex').slice(0, 24);
    const profile = await directory(join(base, id + '-' + key));
    const release = await lock(join(profile, '.preparing'));
    try {
      for (const name of ['home', 'desktop', 'electron', 'project']) await directory(join(profile, name));
      const settings = launchSettings(profile, port);
      // Use the OS short temp path for Chromium's Unix sockets. Force this
      // app to start its own CLI instead of discovering an existing daemon.
      Object.assign(settings.env, { TMPDIR: tmpdir(), CODEX_APP_SERVER_FORCE_CLI: '1', CODEX_APP_SERVER_USE_LOCAL_DAEMON: '0' });
      const home = settings.env.CODEX_HOME, auth = join(home, 'auth.json'), pidFile = join(profile, 'desktop.pid');
      const prior = await read(pidFile);
      if (prior !== null) {
        const status = await state(Number(prior), client.app, settings).catch(() => fail('desktop_unknown'));
        if (status === 'running' && !forceLogin) {
          await configure(home, workspaceId, false);
          const active = await read(auth);
          if (!active) fail('desktop_running');
          if (verifyFile(active, target)) fail('desktop_running');
          guard();
          return { requested: true, alreadyRunning: true };
        }
        if (status !== 'gone') fail(status === 'unknown' ? 'desktop_unknown' : 'desktop_running');
      }
      guard();
      await checkProxy(port, signal).catch(() => { guard(); fail('desktop_proxy'); });
      guard();
      await configure(home, workspaceId);
      const old = await read(auth);
      if (!old && prior !== null && !forceLogin) fail('desktop_relogin');
      const refreshToken = Boolean(old && !forceLogin && verifyFile(old, target));
      const first = !old || forceLogin;
      let candidate, unlockLogin;
      try {
        if (first) {
          unlockLogin = await lock(join(root, '.oauth-login.lock'));
          candidate = await mkdtemp(join(profile, 'login-'));
          await configure(candidate, workspaceId);
        }
        guard();
        const authSettings = { ...settings, env: { ...settings.env, CODEX_HOME: candidate ?? home } };
        let identity;
        try {
          identity = await authenticate({ binary: client.binary, port, signal, settings: authSettings, first, refreshToken, ensureCurrent: guard });
        } catch (error) {
          guard();
          fail(!first && error instanceof DesktopLoginExpired ? 'desktop_relogin' : 'desktop_login');
        }
        guard();
        if (identity?.userId !== userId || identity?.workspaceId !== workspaceId) fail('desktop_identity');
        const raw = await read(join(candidate ?? home, 'auth.json'));
        if (verifyFile(raw, target)) fail('desktop_relogin');
        await configure(home, workspaceId, false);
        if (first) {
          if (await read(auth) !== old) fail('desktop_changed');
          await publish(auth, raw, guard);
        }
      } finally {
        try { if (candidate) await rm(candidate, { recursive: true, force: true }); }
        finally { await unlockLogin?.(); }
      }
      guard();
      if (verifyFile(await read(auth), target)) fail('desktop_relogin');
      // A crash between spawn and recording its PID must not authorize a
      // second writer. Persist an indeterminate marker before crossing it.
      await publish(pidFile, 'starting', guard);
      let child;
      try {
        guard();
        child = start(client.app, settings);
        await new Promise((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
      } catch (error) {
        await unlink(pidFile);
        if (error instanceof DesktopError) throw error;
        fail('desktop_failed');
      }
      // Once spawned, keep the user's process alive even on cancellation.
      await publish(pidFile, String(child.pid), () => {});
      const until = Date.now() + waitMs;
      do {
        guard();
        const status = await state(child.pid, client.app, settings).catch(() => fail('desktop_unknown'));
        if (status === 'gone') fail('desktop_failed');
        if (status === 'running') {
          verifyFile(await read(auth), target);
          guard();
          return { requested: true, alreadyRunning: false };
        }
        if (status !== 'starting') fail('desktop_unknown');
        await delay(250, undefined, { signal }).catch(guard);
      } while (Date.now() < until);
      fail('desktop_unknown');
    } finally { await release(); }
  }
  return {
    async launch(target) {
      if (pending) fail('desktop_busy');
      pending = prepare(target);
      try { return await pending; }
      catch (error) { if (error instanceof DesktopError) throw error; fail('desktop_storage'); }
      finally { pending = undefined; }
    },
    async close() { closing.abort(); await pending?.catch(() => {}); },
  };
}
