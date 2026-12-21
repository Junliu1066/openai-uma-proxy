import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { copyFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { defaultRoot, poolRoot, privateDirectory, projectDir, proxyFor, readAccounts, requireAccount } from '../pool/account-catalog.mjs';
import { authorizationRecord } from '../pool/account-identity.mjs';
import { replaceBackendKey } from '../pool/account-removal.mjs';
import { createPrivateDirectory, withCatalogLock } from '../pool/account-writer.mjs';
import { readBackendKey } from '../pool/gateway.mjs';
import { privateFile } from '../pool/private-fs.mjs';
import { commitLogin, requireWorkspace } from '../pool/workspace-identity.mjs';
import { workspaceChoice } from '../pool/workspace-verifier.mjs';

const executors = new Map();
export function windowsExecutor(port, key) {
  const entry = executors.get(port);
  return entry && key === entry.key ? entry.child : null;
}

function requireSafe(ok) {
  if (!ok) throw new Error('账号运行条件未通过安全检查。');
}

function account(root, id) {
  requireSafe(poolRoot(root) === root && (process.platform !== 'win32' || root === defaultRoot));
  return requireAccount(readAccounts(root), id);
}

function checkAuth(dir, environment, empty = false) {
  const auth = join(dir, 'auth');
  requireSafe(privateDirectory(dir) && privateDirectory(auth));
  const entries = readdirSync(auth);
  for (const name of entries) {
    const path = join(auth, name);
    if (name === 'logs' || name === '.codex-refresh') requireSafe(privateDirectory(path));
    else if (name.endsWith('.json.lock')) requireSafe(entries.includes(name.slice(0, -5)) && privateFile(path));
    else requireSafe(!empty && name.endsWith('.json') && privateFile(path));
  }
  if (empty) return;
  const { record } = authorizationRecord(dir);
  requireSafe(!record.proxy_url || record.proxy_url.trim() === proxyFor(environment));
  return record;
}

export function windowsAuthorized(root, id) {
  try {
    const { environment } = account(root, id);
    const dir = join(root, 'accounts', id);
    requireSafe(environment && privateFile(join(dir, 'client.key')) && readBackendKey(root, id));
    requireWorkspace(checkAuth(dir, environment), dir);
    return true;
  } catch { return false; }
}

function initialize(dir) {
  mkdirSync(dir, { mode:0o700 });
  try {
    for (const name of ['auth','home']) mkdirSync(join(dir, name), { mode:0o700 });
    replaceBackendKey(dir);
  } catch (error) {
    rmSync(dir, { recursive:true });
    throw error;
  }
}

// A stale lock can still protect a live orphan. Never take over or clean a replacement.
function ownDirectory(path, cleanup, remove) {
  const owner = lstatSync(path, { bigint:true });
  cleanup.unshift(() => {
    const current = lstatSync(path, { bigint:true });
    requireSafe(current.dev === owner.dev && current.ino === owner.ino && privateDirectory(path));
    remove();
  });
}
function lock(path, cleanup) {
  mkdirSync(path, { mode:0o700 });
  const pid = join(path, 'pid');
  ownDirectory(path, cleanup, () => { unlinkSync(pid); rmdirSync(path); });
  writeFileSync(pid, `${process.pid}\n`, { flag:'wx', mode:0o600 });
}

async function verifiedCopy(build, temp) {
  const exe = join(temp, 'cli-proxy-api.exe');
  const expected = await readFile(join(build, 'windows.sha256'), 'utf8');
  requireSafe(/^[a-f0-9]{64}(?:\r?\n)?$/.test(expected));
  await copyFile(join(build, 'cli-proxy-api.exe'), exe, constants.COPYFILE_EXCL);
  requireSafe(createHash('sha256').update(await readFile(exe)).digest('hex') === expected.trim());
  return exe;
}

function configure(temp, auth, key, row) {
  const catalog = join(projectDir, 'catalogs', 'models.json');
  const codex = join(projectDir, 'catalogs', 'codex_client_models.json');
  requireSafe(lstatSync(catalog).isFile() && lstatSync(codex).isFile());
  const config = {
    'config-version': 8, models: {catalog, 'codex-catalog':codex},
    server: {host:'127.0.0.1', port:row.port, discovery:{enabled:false}, 'kv-store':{disabled:true}},
    management: {'allow-remote':false, 'secret-key':'', 'disable-control-panel':true},
    access: {'api-keys':[key]}, requests: {'proxy-url':proxyFor(row.environment), 'passthrough-headers':true},
    routing: {retry:{'request-retry':0, 'max-retry-credentials':1, 'max-retry-interval':0}},
    upstream: {codex:{'disable-codex-cloaking':true, 'stream-bootstrap-buffering':false}},
    oauth: {'auth-dir':auth}, multimedia: {'disable-image-generation':'passthrough'},
    observability: {logs:{debug:false, 'logging-to-file':false, 'request-log':false, 'error-logs-max-files':0}},
    plugins: {enabled:false},
  };
  const path = join(temp, 'config.yaml');
  writeFileSync(path, JSON.stringify(config), { flag:'wx', mode:0o600 });
  return path;
}

async function execute(root, id, action, handle, cleanup, { build = join(projectDir,'.build'), launch = spawn, inherit }) {
  if (action === 'check-authorized') return windowsAuthorized(root,id) ? 0 : 1;
  const renew = action === 'reauthorize', login = renew || action === 'login-manual';
  requireSafe(login || action === 'serve' || action === 'serve-test');
  const base = join(root, 'accounts'), dir = join(base, id), instance = join(dir, 'lock');
  const stage = renew ? join(instance, 'reauthorize') : dir;
  const row = await withCatalogLock(root, () => {
    const row = account(root, id);
    requireSafe(row.environment && (action === 'login-manual' || row.enabled === (action === 'serve')));
    if (action === 'login-manual') {
      createPrivateDirectory(base);
      if (!privateDirectory(dir)) initialize(dir);
    }
    requireSafe(privateDirectory(base) && privateDirectory(dir));
    if (renew) requireSafe(privateDirectory(instance) && privateDirectory(stage));
    else lock(instance, cleanup);
    if (login) lock(join(root, '.oauth-login.lock'), cleanup);
    return row;
  });
  requireSafe(!handle.killed && privateFile(join(dir,'client.key')));
  const key = readBackendKey(root,id);
  const temp = mkdtempSync(join(root, '.executor-'));
  ownDirectory(temp, cleanup, () => rmSync(temp, { recursive:true, maxRetries:3 }));
  const home = join(stage,'home');
  if (renew) requireSafe(privateDirectory(home));
  else createPrivateDirectory(home);
  const {locale,timezone} = row.environment;
  const system = process.env.SystemRoot || 'C:\\Windows';
  const env = { SystemRoot:system, WINDIR:system, PATH:join(system,'System32'), HOME:home, USERPROFILE:home,
    APPDATA:home, LOCALAPPDATA:home, TEMP:temp, TMP:temp, LANG:locale, LC_ALL:locale, TZ:timezone };
  const record = checkAuth(dir, row.environment, login && !renew);
  let auth = join(stage,'auth');
  if (renew) checkAuth(stage,row.environment,true);
  else if (login) {
    auth = join(temp,'auth');
    mkdirSync(auth,{mode:0o700});
  } else {
    const identity = requireWorkspace(record,dir);
    env.UMA_SELECTED_WORKSPACE = identity.id;
    env.UMA_SELECTED_PLAN = identity.plan;
    env.UMA_WORKSPACE_BLOCK = join(dir,'workspace-blocked');
  }
  const exe = await verifiedCopy(build,temp);
  const config = configure(temp,auth,key,row);
  const args = ['--config',config,...(login ? ['--codex-login','--no-browser'] : ['--local-model'])];
  requireSafe(!handle.killed);
  const child = launch(exe,args,{ cwd:temp, env, windowsHide:true, stdio:login ? (inherit ? 'inherit' : 'pipe') : 'ignore' });
  handle.pid = child.pid;
  handle.stop = () => child.kill('SIGTERM');
  if (!login && child.pid) {
    executors.set(row.port, { child, key });
    cleanup.unshift(() => {
      if (executors.get(row.port)?.child === child) executors.delete(row.port);
    });
  }
  const status = await new Promise(resolve => {
    child.on('error', () => { /* close follows a spawn failure; signal errors do not release the lock. */ });
    child.once('close', code => resolve(code));
    if (login && !inherit) {
      child.stdin.on('error', () => handle.stdin.destroy());
      handle.stdin.pipe(child.stdin);
      child.stdout.pipe(handle.stdout);
      child.stderr.pipe(handle.stderr);
    }
  });
  requireSafe(!handle.killed && status === 0);
  if (login) {
    checkAuth(renew ? stage : temp, row.environment);
    if (!renew) {
      checkAuth(dir,row.environment,true);
      await commitLogin(dir, auth, process.env.UMA_LOGIN_TARGET, process.env.UMA_LOGIN_PLAN,
        (record,target) => workspaceChoice(record,row.environment,target));
      requireSafe(windowsAuthorized(root,id));
    }
  }
  return 0;
}

// Return immediately to the existing lifecycle manager even while waiting for the
// catalog lock. Only report exit after the direct child closes and staging settles.
export function windowsBridge(root, id, action, options = {}) {
  const handle = Object.assign(new EventEmitter(), { killed:false, exitCode:null,
    stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
    kill() {
      if (this.exitCode !== null) return false;
      this.killed = true;
      return this.stop?.() ?? true;
    },
  });
  const abort = () => handle.kill();
  const cleanup = [];
  options.signal?.addEventListener('abort',abort,{once:true});
  queueMicrotask(async () => {
    let status = 1;
    try {
      requireSafe(!handle.killed && !options.signal?.aborted);
      account(root,id);
      status = await execute(root,id,action,handle,cleanup,options);
    } catch { /* Do not expose config, parser excerpts or OAuth diagnostics. */ }
    for (const release of cleanup) { try { release(); } catch { status = 1; } }
    options.signal?.removeEventListener('abort',abort);
    handle.stdin.destroy(); handle.stdout.end(); handle.stderr.end();
    handle.exitCode = status;
    handle.emit('exit',status);
    handle.emit('close',status);
  });
  return handle;
}
