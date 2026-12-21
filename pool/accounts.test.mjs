import { token } from './workspace-fixture.mjs';
const offlineRecord = JSON.stringify({ type:'codex', refresh_token:'offline-fixture', account_id:'a', plan_type:'team', access_token:token() });
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { catalogRevision, checkEgress, deleteLocalAccount, disableForRemoval, readAccounts, validId,
  distinctExits, observeEgresses, parseObservation, requireDistinct } from './accounts.mjs';

const exec = promisify(execFile);
const modulePath = fileURLToPath(new URL('./accounts.mjs', import.meta.url));
const scriptPath = fileURLToPath(new URL('../local.sh', import.meta.url));
const mode = (path) => lstatSync(path).mode & 0o777;

function fixture(t, { slots = true } = {}) {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'codex-pool-test-')));
  assert.ok(lstatSync(temporary).isDirectory());
  // Only ever remove this test's exact mkdtemp directory and its children.
  t.after(() => {
    assert.match(temporary, /\/codex-pool-test-[\w]+$/);
    // The Node test harness closes all children before teardown.
    return import('node:fs/promises').then(({ rm }) => rm(temporary, { recursive: true }));
  });
  const root = join(temporary, 'pool state');
  if (slots) provisionSlots(root);
  return { temporary, root, cli: makeCli(modulePath, root) };
}

// A provisioned pool gives every newly registered account its own exit.
function provisionSlots(root, count = 64, extra = {}) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const slots = Array.from({ length: count }, (_, index) => ({
    proxyPort: 17000 + index, node: `测试节点 ${index + 1}`,
    locale: 'en_US.UTF-8', timezone: 'UTC',
  }));
  // These synthetic slots are not proxies. Never probe a host's real loopback services.
  writeFileSync(join(root, 'egress.json'), JSON.stringify({ allowSharedIp: false, verifyEgress: 'off', slots, ...extra }), { mode: 0o600 });
}

function makeCli(script, root) {
  return (...args) => spawnSync(process.execPath, [script, '--root', root, ...args], { encoding: 'utf8' });
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function refused(result, message) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, message);
}

function writeRows(root, rows) {
  writeFileSync(join(root, 'accounts.json'), JSON.stringify(rows), { mode: 0o600 });
}

async function waitForFile(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`等待文件超时：${path}`);
}

// Copy the project so a stub diagnostics binary can stand in for the pinned release.
function offlineLoginProject(temporary, root, stub) {
  const project = join(temporary, 'standalone');
  mkdirSync(join(project, 'pool'), { recursive: true });
  mkdirSync(join(project, '.build'));
  const moduleCopy = join(project, 'pool', 'accounts.mjs');
  copyFileSync(modulePath, moduleCopy);
  for (const name of [
    'private-access', 'private-fs',
    'auto-egress', 'exit-ip', 'workspace-identity', 'workspace-claims', 'account-catalog',
    'account-writer', 'account-authorization', 'account-identity', 'account-removal', 'identity-guard', 'health',
    'health-store', 'fault-policy', 'observe', 'messages-observer', 'response-metadata',
    'quota-availability', 'quota-cycles', 'quota-sample', 'delivery', 'credential-reader', 'retry-time',
  ]) {
    copyFileSync(new URL(`./${name}.mjs`, import.meta.url), join(project, 'pool', `${name}.mjs`));
  }
  writeFileSync(join(project, 'pool', 'workspace-verifier.mjs'), "export async function workspaceChoice(record, env, id) { return {account_id:id,plan_type:'team'} }");
  copyFileSync(scriptPath, join(project, 'local.sh'));
  mkdirSync(join(project, 'catalogs'));
  for (const name of ['models.json', 'codex_client_models.json']) {
    copyFileSync(new URL(`../catalogs/${name}`, import.meta.url), join(project, 'catalogs', name));
  }
  writeFileSync(join(project, '.build', 'cli-proxy-api-diagnostics'), stub, { mode: 0o700 });
  writeFileSync(join(project, '.build', 'diagnostics.sha256'), createHash('sha256').update(stub).digest('hex'));
  return { moduleCopy, cli: makeCli(moduleCopy, root) };
}

function seedAuthorization(root, id) {
  const state = join(root, 'accounts', id);
  mkdirSync(join(state, 'auth'), { recursive: true, mode: 0o700 });
  writeFileSync(join(state, 'client.key'), `${'0'.repeat(64)}\n`, { mode: 0o600 });
  writeFileSync(join(state, 'auth', 'fixture.json'), offlineRecord, { mode: 0o600 });
  return state;
}

test('未创建或空的私有状态根返回空数组；list 不创建状态根', (t) => {
  const { cli, root } = fixture(t, { slots: false });
  assert.deepEqual(readAccounts(root), []);
  assert.deepEqual(JSON.parse(ok(cli('list'))), []);
  assert.equal(lstatSync(root, { throwIfNoEntry: false }), undefined);
  mkdirSync(root, { mode: 0o700, recursive: true });
  assert.deepEqual(readAccounts(root), []);
});

test('批量登记只写入 ID、固定端口、禁用状态和独立出口，不创建凭证目录', (t) => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'alpha', 'team-1'));
  const rows = [
    { id: 'alpha', port: 18400, enabled: false, environment: { proxyPort: 17000, locale: 'en_US.UTF-8', timezone: 'UTC' } },
    { id: 'team-1', port: 18401, enabled: false, environment: { proxyPort: 17001, locale: 'en_US.UTF-8', timezone: 'UTC' } },
  ];
  assert.deepEqual(readAccounts(root), rows);
  assert.deepEqual(JSON.parse(ok(cli('list'))), rows);
  assert.equal(mode(root), 0o700);
  assert.equal(mode(join(root, 'accounts.json')), 0o600);
  assert.equal(lstatSync(join(root, 'accounts'), { throwIfNoEntry: false }), undefined);
});

test('账号绑定保存独立端口和环境，重复端口不会改写清单', t => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'alpha', 'beta'));
  ok(cli('bind', 'alpha', '17901', 'en_US.UTF-8', 'Asia/Taipei'));
  refused(cli('bind', 'beta', '17901', 'zh_CN.UTF-8', 'UTC'), /已绑定其他账号/);
  assert.deepEqual(readAccounts(root)[1].environment, { proxyPort: 17001, locale: 'en_US.UTF-8', timezone: 'UTC' });
  ok(cli('bind', 'beta', '17902', 'zh_CN.UTF-8', 'UTC'));
  assert.deepEqual(readAccounts(root).map(row => row.environment), [
    { proxyPort: 17901, locale: 'en_US.UTF-8', timezone: 'Asia/Taipei' },
    { proxyPort: 17902, locale: 'zh_CN.UTF-8', timezone: 'UTC' },
  ]);
});

test('账号绑定拒绝越界端口、无效时区和系统不存在的语言区域', t => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'alpha'));
  refused(cli('bind', 'alpha', '65536', 'en_US.UTF-8', 'UTC'), /环境配置无效/);
  refused(cli('bind', 'alpha', '17901', 'en_US.UTF-8', 'Asia/Invalid'), /时区无效/);
  refused(cli('bind', 'alpha', '17901', 'zz_ZZ.UTF-8', 'UTC'), /没有安装/);
  // A refused bind leaves the auto-assigned exit untouched.
  assert.deepEqual(readAccounts(root)[0].environment, { proxyPort: 17000, locale: 'en_US.UTF-8', timezone: 'UTC' });
});

test('公网出口检查按账号查询，且拒绝多个入口共用 IP', async () => {
  const rows = [{ id: 'alpha', environment: { proxyPort: 17901 } }, { id: 'beta', environment: { proxyPort: 17902 } }];
  const ip = new Map([['http://127.0.0.1:17901', '192.0.2.1'], ['http://127.0.0.1:17902', '192.0.2.2']]);
  assert.deepEqual(await checkEgress(rows, async proxy => ip.get(proxy)), [
    { id: 'alpha', ip: '192.0.2.1' }, { id: 'beta', ip: '192.0.2.2' },
  ]);
  await assert.rejects(checkEgress(rows, async () => '192.0.2.1'), /共用出口 IP/);
});

test('公网出口检查拒绝未配置、连接失败和非法响应', async () => {
  const rows = [{ id: 'alpha', environment: { proxyPort: 17901 } }];
  await assert.rejects(checkEgress([], async () => assert.fail()), /没有可检查/);
  await assert.rejects(checkEgress([{ id: 'alpha' }], async () => assert.fail()), /尚未绑定/);
  await assert.rejects(checkEgress(rows, async () => { throw new Error('offline'); }), /不可达/);
  await assert.rejects(checkEgress(rows, async () => '<!doctype html>'), /有效 IPv4/);
});

test('共享 slug 规则允许数字开头和 64 字符，拒绝换行、65 字符和空分段', () => {
  assert.equal(validId(`9${'z'.repeat(63)}`), true);
  assert.equal(validId('a-1'), true);
  for (const invalid of ['a\n', 'z'.repeat(65), 'a--b', 'a-', '']) {
    assert.equal(validId(invalid), false);
  }
});

test('非法 slug、批内重复或已登记 ID 都使整个 add 回滚', (t) => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'existing'));
  const before = readAccounts(root);
  refused(cli('add', 'ok-id', '../unsafe'), /小写 slug/);
  refused(cli('add', 'ok-id', 'Unsafe'), /小写 slug/);
  refused(cli('add', 'ok-id', 'ok-id'), /重复 ID/);
  refused(cli('add', 'ok-id', 'existing'), /已登记/);
  assert.deepEqual(readAccounts(root), before);
});

test('端口含两个边界；一批超出上限不会部分登记', (t) => {
  const { cli, root } = fixture(t);
  mkdirSync(root, { mode: 0o700, recursive: true });
  const base = Array.from({ length: 1099 }, (_, i) => ({ id: `acc-${i}`, port: 18400 + i, enabled: false }));
  writeRows(root, base);
  refused(cli('add', 'last', 'overflow'), /端口已用完/);
  assert.deepEqual(readAccounts(root), base.map(row => ({ ...row })));
  ok(cli('add', 'last'));
  // The newly registered account also inherits a provisioned exit.
  assert.deepEqual(readAccounts(root).at(-1), {
    id: 'last', port: 19499, enabled: false,
    environment: { proxyPort: 17000, locale: 'en_US.UTF-8', timezone: 'UTC' },
  });
});

test('多个写进程不丢记录；同期读进程只观察完整批次', async (t) => {
  const { root } = fixture(t);
  const batchCount = 10;
  let done = false;
  const writers = Promise.all(Array.from({ length: batchCount }, (_, i) =>
    exec(process.execPath, [modulePath, '--root', root, 'add', `a-${i}`, `b-${i}`])));
  const settled = writers.finally(() => { done = true; });
  const observed = (async () => {
    while (!done) {
      const snapshot = readAccounts(root);
      assert.equal(snapshot.length % 2, 0);
      for (let i = 0; i < snapshot.length; i += 2) {
        assert.equal(snapshot[i + 1].id, snapshot[i].id.replace('a-', 'b-'));
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })();
  const results = await Promise.allSettled([settled, observed]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const final = readAccounts(root);
  assert.equal(final.length, batchCount * 2);
  assert.equal(new Set(final.map(({ port }) => port)).size, batchCount * 2);
});

test('不抢占已有写锁；被锁期间仍可读旧视图', (t) => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'alpha'));
  const lock = join(root, '.accounts.lock');
  mkdirSync(lock, { mode: 0o700 });
  const before = readAccounts(root);
  refused(cli('add', 'other'), /账号清单正被锁定/);
  assert.deepEqual(readAccounts(root), before);
  rmdirSync(lock);
  ok(cli('add', 'other'));
});

test('批量启用只检查已存在的本地授权；批量禁用不触碰凭证', (t) => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'alpha', 'beta'));
  const before = readAccounts(root);
  const alpha = seedAuthorization(root, 'alpha');
  refused(cli('enable', 'alpha', 'beta'), /整批未修改/);
  assert.deepEqual(readAccounts(root), before);
  const beta = seedAuthorization(root, 'beta');
  const betaCredential = join(beta, 'auth', 'fixture.json');
  const alphaCredential = join(alpha, 'auth', 'fixture.json');
  const content = readFileSync(betaCredential);
  chmodSync(betaCredential, 0o644);
  refused(cli('enable', 'alpha', 'beta'), /600/);
  assert.deepEqual(readAccounts(root), before);
  chmodSync(betaCredential, 0o600);
  assert.match(ok(cli('enable', 'alpha', 'beta')), /不导入凭证/);
  assert.ok(readAccounts(root).every(({ enabled }) => enabled));
  refused(cli('disable', 'alpha', 'missing'), /未登记/);
  assert.ok(readAccounts(root).every(({ enabled }) => enabled));
  ok(cli('disable', 'alpha', 'beta'));
  assert.deepEqual(readAccounts(root), before);
  assert.deepEqual(readFileSync(alphaCredential), content);
  assert.deepEqual(readFileSync(betaCredential), content);
});

test('拒绝清单中的未知字段、重复端口和损坏内容；不打印解析片段', (t) => {
  const { cli, root } = fixture(t);
  const row = { id: 'alpha', port: 18400, enabled: false };
  mkdirSync(root, { mode: 0o700, recursive: true });
  writeRows(root, [{ ...row, password: 'offline-fixture' }]);
  assert.throws(() => readAccounts(root), /非法记录/);
  writeRows(root, [row, { ...row, id: 'beta' }]);
  assert.throws(() => readAccounts(root), /重复/);
  writeFileSync(join(root, 'accounts.json'), 'offline-fixture');
  const result = cli('list');
  refused(result, /不是有效的 JSON/);
  assert.doesNotMatch(result.stderr, /offline-fixture/);
});

test('CLI 自己写入的 logs 目录不被当作陌生凭证条目', (t) => {
  const { cli, root } = fixture(t);
  const bridge = (...args) => spawnSync('/bin/bash', [scriptPath, '--pool-account', ...args], { encoding: 'utf8' });
  ok(cli('add', 'alpha'));
  mkdirSync(join(root, 'accounts', 'alpha', 'auth'), { recursive: true, mode: 0o700 });
  chmodSync(join(root, 'accounts', 'alpha'), 0o700);
  // check-authorized also validates the local client Key first.
  writeFileSync(join(root, 'accounts', 'alpha', 'client.key'), 'a'.repeat(64), { mode: 0o600 });
  const dir = join(root, 'accounts', 'alpha', 'auth');
  writeFileSync(join(dir, 'codex-alpha.json'), offlineRecord, { mode: 0o600 });
  writeFileSync(join(dir, 'codex-alpha.json.lock'), '', { mode: 0o600 });
  // The pinned CLI creates this directory beside its credential.
  mkdirSync(join(dir, 'logs'), { mode: 0o700 });
  ok(bridge(root, 'alpha', 'check-authorized'));

  // Anything outside the known shapes must still be rejected.
  writeFileSync(join(dir, 'stranger.txt'), 'x', { mode: 0o600 });
  refused(bridge(root, 'alpha', 'check-authorized'), /未知条目/);
});

test('移除已停用账号保留 OAuth 文件并撤销固定 Key', t => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'alpha', 'beta'));
  const account = join(root, 'accounts', 'alpha');
  mkdirSync(join(account, 'auth'), { recursive: true, mode: 0o700 });
  const file = join(account, 'auth', 'fixture.json');
  writeFileSync(file, '{}', { mode: 0o600 });
  mkdirSync(join(root, 'admin-keys'), { mode: 0o700 });
  const key = join(root, 'admin-keys', 'alpha');
  writeFileSync(key, 'fixture', { mode: 0o600 });
  mkdirSync(join(account, 'lock'), { mode: 0o700 });
  refused(cli('remove', 'alpha'), /仍在运行/);
  assert.equal(readFileSync(key, 'utf8'), 'fixture');
  rmdirSync(join(account, 'lock'));
  ok(cli('remove', 'alpha'));
  assert.deepEqual(readAccounts(root).map(row => row.id), ['beta']);
  assert.equal(readFileSync(file, 'utf8'), '{}');
  assert.throws(() => readFileSync(key), { code: 'ENOENT' });
});

test('拒绝非私有根、符号链接和指向外部状态的账号目录', (t) => {
  const { temporary, cli, root } = fixture(t);
  chmodSync(root, 0o755);
  refused(cli('add', 'alpha'), /权限为 700/);
  chmodSync(root, 0o700);
  const external = join(temporary, 'external');
  mkdirSync(external, { mode: 0o700 });
  symlinkSync(external, join(temporary, 'redirect'));
  assert.throws(() => readAccounts(join(temporary, 'redirect')), /符号链接/);
  symlinkSync(join(external, 'accounts.json'), join(root, 'accounts.json'));
  assert.throws(() => readAccounts(root), /ELOOP/);
  unlinkSync(join(root, 'accounts.json'));
  ok(cli('add', 'alpha'));
  mkdirSync(join(root, 'accounts'), { mode: 0o700 });
  symlinkSync(external, join(root, 'accounts', 'alpha'));
  refused(cli('login', 'alpha'), /符号链接/);
  refused(cli('enable', 'alpha'), /权限为 700/);
});

test('CLI 和脚本桥均拒绝未登记和未启用启动，不接收任意端口覆写', (t) => {
  const { cli, root } = fixture(t);
  const bridge = (...args) => spawnSync('/bin/bash', [scriptPath, '--pool-account', ...args], { encoding: 'utf8' });
  ok(cli('add', 'alpha'));
  refused(cli('login', 'stranger'), /未登记/);
  refused(cli('serve', 'stranger'), /未登记/);
  refused(cli('serve', 'alpha'), /未启用/);
  refused(bridge(root, 'stranger', 'init'), /未登记/);
  refused(bridge(root, 'alpha', 'serve'), /未启用/);
  refused(bridge('./relative', 'alpha', 'serve'), /作用域无效/);
  refused(bridge(root, '../alpha', 'init'), /作用域无效/);
  refused(bridge(root, 'alpha', 'verify'), /作用域无效/);
  refused(bridge(root, 'alpha', 'serve', '19000'), /作用域无效/);
});

test('离线诊断替身验证 login 复用 init/manual、按登记端口配置且不自动启用', (t) => {
  const { temporary, root } = fixture(t);
  const betaHome = join(root, 'accounts', 'beta', 'home');
  const stub = `#!${process.execPath}
const fs = require('node:fs');
const { join } = require('node:path');
const [flag, configPath, action, browser] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
if (flag !== '--config' || action !== '--codex-login' || browser !== '--no-browser' ||
    config.server.host !== '127.0.0.1' || config.server.port !== 18401 ||
    !config.oauth['auth-dir'].endsWith('/login-auth') ||
    config.requests['proxy-url'] !== 'http://127.0.0.1:17902' ||
    process.env.LANG !== 'ja_JP.UTF-8' || process.env.LC_ALL !== 'ja_JP.UTF-8' ||
    process.env.TZ !== 'Asia/Tokyo' || process.env.HOME !== ${JSON.stringify(betaHome)}) process.exit(7);
fs.writeFileSync(join(config.oauth['auth-dir'], 'fixture.json'), ${JSON.stringify(offlineRecord)}, { mode: 0o600 });
`;
  const { cli } = offlineLoginProject(temporary, root, stub);
  ok(cli('add', 'alpha', 'beta'));
  ok(cli('bind', 'beta', '17902', 'ja_JP.UTF-8', 'Asia/Tokyo'));
  assert.match(ok(cli('login', 'beta')), /已确认本机凭证保存成功/);
  const state = join(root, 'accounts', 'beta');
  assert.equal(mode(join(root, 'accounts')), 0o700);
  assert.equal(mode(state), 0o700);
  assert.equal(mode(join(state, 'auth')), 0o700);
  assert.equal(mode(join(state, 'home')), 0o700);
  assert.equal(mode(join(state, 'client.key')), 0o600);
  assert.equal(readAccounts(root)[1].enabled, false);
  refused(cli('login', 'beta'), /不会自动选择或覆盖/);
  ok(cli('enable', 'beta'));
  assert.equal(readAccounts(root)[1].enabled, true);
  // This copied project has no release archive: scoped serve never executes a real binary.
  refused(cli('serve', 'beta'), /缓存诊断版摘要无效|cache-proxy/);
});

test('不同账号不能同时授权：全局锁跨进程串行，结束后释放', async (t) => {
  const { temporary, root } = fixture(t);
  const home = id => join(root, 'accounts', id, 'home');
  const stub = `#!${process.execPath}
const fs = require('node:fs');
const { join } = require('node:path');
const [, configPath] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const ownHome = process.env.HOME;
fs.writeFileSync(join(ownHome, 'started'), '');
const deadline = Date.now() + 5000;
while (!fs.existsSync(join(ownHome, 'release')) && Date.now() < deadline) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
fs.writeFileSync(join(config.oauth['auth-dir'], 'fixture.json'), ${JSON.stringify(offlineRecord)}, { mode: 0o600 });
`;
  const { moduleCopy, cli } = offlineLoginProject(temporary, root, stub);
  ok(cli('add', 'alpha', 'beta'));
  const globalLock = join(root, '.oauth-login.lock');
  mkdirSync(globalLock, { mode: 0o700 });
  // Even a stale or unpublished PID cannot justify deleting an existing lock.
  refused(cli('login', 'alpha'), /另一个账号正在授权/);
  writeFileSync(join(globalLock, 'pid'), '2147483647\n');
  refused(cli('login', 'alpha'), /另一个账号正在授权/);
  unlinkSync(join(globalLock, 'pid'));
  rmdirSync(globalLock);
  const first = exec(process.execPath, [moduleCopy, '--root', root, 'login', 'alpha']);
  await waitForFile(join(home('alpha'), 'started'), 4000);
  refused(cli('bind', 'alpha', '17901', 'en_US.UTF-8', 'UTC'), /先停止账号实例/);
  // A separate process for another account must be refused while the callback port is held.
  refused(cli('login', 'beta'), /另一个账号正在授权/);
  assert.equal(mode(join(root, '.oauth-login.lock')), 0o700);
  writeFileSync(join(home('alpha'), 'release'), '');
  const { stdout } = await first;
  assert.match(stdout, /已确认本机凭证保存成功/);
  assert.equal(lstatSync(join(root, '.oauth-login.lock'), { throwIfNoEntry: false }), undefined);
  writeFileSync(join(home('beta'), 'release'), '');
  assert.match(ok(cli('login', 'beta')), /已确认本机凭证保存成功/);
});


test('管理台删除清除本地授权并使旧密钥失效，保留其他账号、日志和调用历史', async t => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'alpha', 'beta'));
  const dir = join(root, 'accounts', 'alpha');
  const auth = join(dir, 'auth');
  const keys = join(root, 'admin-keys');
  mkdirSync(join(auth, 'logs'), { recursive: true, mode: 0o700 });
  mkdirSync(keys, { mode: 0o700 });
  const journal = join(auth, '.codex-refresh');
  const claim = join(journal, 'a'.repeat(64));
  mkdirSync(claim, { recursive: true, mode: 0o700 });
  const removed = [join(claim, 'receipt'), join(auth, 'fixture.json'), join(auth, 'fixture.json.lock'), join(keys, 'alpha')];
  const kept = [join(auth, 'logs', 'history'), join(keys, 'beta'), join(root, 'history.sqlite')];
  for (const file of [...removed, ...kept, join(dir, 'client.key')]) writeFileSync(file, 'fixture', { mode: 0o600 });
  let detached = false;
  await deleteLocalAccount(root, 'alpha', () => { detached = true; });
  assert.equal(detached, true);
  assert.equal(existsSync(journal), false);
  for (const file of removed) assert.equal(existsSync(file), false);
  for (const file of kept) assert.equal(readFileSync(file, 'utf8'), 'fixture');
  assert.match(readFileSync(join(dir, 'client.key'), 'utf8').trim(), /^[0-9a-f]{64}$/);
  assert.equal(mode(join(dir, 'client.key')), 0o600);
  assert.deepEqual(readAccounts(root).map(row => row.id), ['beta']);
  ok(cli('add', 'alpha'));
  refused(cli('enable', 'alpha'), /授权/);
});

test('永久删除拒绝占用中的账号及指向其他目录的授权路径', async t => {
  const { cli, root, temporary } = fixture(t);
  ok(cli('add', 'alpha'));
  const dir = join(root, 'accounts', 'alpha');
  mkdirSync(join(dir, 'lock'), { recursive: true, mode: 0o700 });
  const outside = join(temporary, 'outside.json');
  writeFileSync(outside, 'keep', { mode: 0o600 });
  symlinkSync(temporary, join(dir, 'auth'));
  const remove = () => deleteLocalAccount(root, 'alpha', () => assert.fail('不能提前清理分组'));
  await assert.rejects(remove(), /仍在运行/);
  rmdirSync(join(dir, 'lock'));
  await assert.rejects(remove(), /符号链接/);
  assert.equal(readFileSync(outside, 'utf8'), 'keep');
  assert.equal(existsSync(join(dir, 'lock')), false);
  assert.equal(readAccounts(root)[0].id, 'alpha');
});


test('等待停止期间清单被替换时，旧确认不能删除同名账号', async t => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'alpha'));
  writeRows(root, [{ id: 'alpha', port: 18400, enabled: true }]);
  const original = catalogRevision(root);
  const disabled = await disableForRemoval(root, 'alpha', original);
  assert.equal(readAccounts(root)[0].enabled, false);
  assert.notEqual(disabled, original);
  ok(cli('remove', 'alpha'));
  ok(cli('add', 'alpha'));
  await assert.rejects(deleteLocalAccount(root, 'alpha', () => assert.fail('旧确认不能移除分组'), disabled),
    { code: 'catalog_changed' });
  assert.equal(readAccounts(root)[0].id, 'alpha');
});


test('授权刷新目录中存在未知文件时保留凭证和原文件', async t => {
  const { cli, root } = fixture(t);
  ok(cli('add', 'alpha'));
  const auth = join(root, 'accounts', 'alpha', 'auth');
  const claim = join(auth, '.codex-refresh', 'b'.repeat(64));
  mkdirSync(claim, { recursive: true, mode: 0o700 });
  const files = [join(auth, 'fixture.json'), join(claim, 'unknown')];
  for (const file of files) writeFileSync(file, 'keep', { mode: 0o600 });
  await assert.rejects(deleteLocalAccount(root, 'alpha', () => assert.fail('不能提前清理分组')), { code: 'unknown_auth_file' });
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), 'keep');
});

test('新账号自动继承独立出口；出口槽用尽时整批不登记', (t) => {
  const { cli, root } = fixture(t, { slots: false });
  provisionSlots(root, 2);
  ok(cli('add', 'alpha', 'beta'));
  assert.deepEqual(readAccounts(root).map(({ environment }) => environment.proxyPort), [17000, 17001]);
  const before = readAccounts(root);
  refused(cli('add', 'gamma', 'delta'), /出口槽已用完/);
  assert.deepEqual(readAccounts(root), before);
});

test('未绑定出口的账号不能启用，也不能启动', (t) => {
  const { cli, root } = fixture(t);
  mkdirSync(root, { mode: 0o700, recursive: true });
  writeRows(root, [{ id: 'alpha', port: 18400, enabled: false }]);
  refused(cli('enable', 'alpha'), /尚未绑定独立出口/);
  writeRows(root, [{ id: 'alpha', port: 18400, enabled: true }]);
  refused(cli('serve', 'alpha'), /尚未绑定独立出口/);
});

test('sync-egress 为未绑定账号补出口，运行中的账号拒绝改绑', (t) => {
  const { cli, root } = fixture(t, { slots: false });
  provisionSlots(root, 2);
  mkdirSync(root, { mode: 0o700, recursive: true });
  writeRows(root, [{ id: 'alpha', port: 18400, enabled: false }, { id: 'beta', port: 18401, enabled: false }]);
  assert.match(ok(cli('sync-egress')), /已为未绑定账号分配独立出口/);
  assert.deepEqual(readAccounts(root).map(({ environment }) => environment.proxyPort), [17000, 17001]);
  writeRows(root, [{ id: 'alpha', port: 18400, enabled: false }]);
  mkdirSync(join(root, 'accounts', 'alpha', 'lock'), { recursive: true, mode: 0o700 });
  refused(cli('sync-egress'), /正在运行或授权/);
});

test('slots 报告占用账号和共用开关', (t) => {
  const { cli, root } = fixture(t, { slots: false });
  provisionSlots(root, 2, { allowSharedIp: true });
  ok(cli('add', 'alpha'));
  const catalog = JSON.parse(ok(cli('slots')));
  assert.equal(catalog.allowSharedIp, true);
  assert.deepEqual(catalog.slots.map(({ account }) => account), ['alpha', null]);
});

test('出口槽配置拒绝重复端口和未知字段', (t) => {
  const { cli, root } = fixture(t, { slots: false });
  mkdirSync(root, { mode: 0o700, recursive: true });
  const slot = { proxyPort: 17000, node: '同一节点', locale: 'en_US.UTF-8', timezone: 'UTC' };
  writeFileSync(join(root, 'egress.json'), JSON.stringify({ allowSharedIp: false, slots: [slot, slot] }), { mode: 0o600 });
  refused(cli('add', 'alpha'), /重复的代理端口/);
  writeFileSync(join(root, 'egress.json'), JSON.stringify({ allowSharedIp: false, slots: [], extra: 1 }), { mode: 0o600 });
  refused(cli('add', 'alpha'), /格式无效/);
});

test('允许共用出口时 check-egress 标注共用方而不失败', async () => {
  const rows = [{ id: 'alpha', environment: { proxyPort: 17901 } }, { id: 'beta', environment: { proxyPort: 17902 } }];
  assert.deepEqual(await checkEgress(rows, async () => '192.0.2.9', { allowSharedIp: true }), [
    { id: 'alpha', ip: '192.0.2.9' },
    { id: 'beta', ip: '192.0.2.9', sharedWith: 'alpha' },
  ]);
});

test('verifyEgress=off 时不探测也不写观测记录', t => {
  const { cli, root } = fixture(t, { slots: false });
  provisionSlots(root, 2, { verifyEgress: 'off' });
  const added = ok(cli('add', 'alpha'));
  assert.equal(added, '');
  assert.equal(lstatSync(join(root, 'egress-observed.json'), { throwIfNoEntry: false }), undefined);
});

test('出口观测配置拒绝未知模式和非 https 观测地址', t => {
  const { cli, root } = fixture(t, { slots: false });
  provisionSlots(root, 1, { verifyEgress: 'always' });
  refused(cli('add', 'alpha'), /verifyEgress/);
  provisionSlots(root, 1, { observer: 'http://127.0.0.1:9/ip' });
  refused(cli('add', 'alpha'), /observer/);
});

test('出口探测解析纯文本与观测接口回传的指纹', () => {
  assert.deepEqual(parseObservation('192.0.2.7\n'), { ip: '192.0.2.7' });
  assert.deepEqual(parseObservation('{"ip":"192.0.2.8","user_agent":"curl/8.7.1","ja4":"t13d1516h2"}'), {
    ip: '192.0.2.8', userAgent: 'curl/8.7.1', ja4: 't13d1516h2',
  });
  assert.deepEqual(parseObservation('{"ip":"192.0.2.9","ja4":"not a hash"}'), { ip: '192.0.2.9' });
  assert.throws(() => parseObservation('  '), /空响应/);
  assert.throws(() => parseObservation('{oops'), /JSON 无效/);
});

test('共用出口按观测结果标注，允许共用时只标记不拒绝', () => {
  const observed = [{ id: 'alpha', ip: '192.0.2.1' }, { id: 'beta', ip: '192.0.2.1' }];
  const { results, conflicts } = distinctExits(observed);
  assert.deepEqual(results, [{ id: 'alpha', ip: '192.0.2.1' }, { id: 'beta', ip: '192.0.2.1', sharedWith: 'alpha' }]);
  assert.equal(conflicts.length, 1);
  assert.throws(() => requireDistinct(results), /共用出口 IP/);
  assert.deepEqual(requireDistinct(results, { allowSharedIp: true }), results);
});

test('观测按本机代理端口取值并按序返回，重复端口只探测一次', async () => {
  const calls = [];
  const probe = async (proxy) => {
    calls.push(proxy);
    return { ip: proxy.endsWith('17901') ? '192.0.2.1' : '192.0.2.2' };
  };
  const accounts = [
    { id: 'alpha', environment: { proxyPort: 17901 } },
    { id: 'beta', environment: { proxyPort: 17902 } },
    { id: 'gamma', environment: { proxyPort: 17901 } },
  ];
  assert.deepEqual(await observeEgresses(accounts, { probe }), [
    { id: 'alpha', ip: '192.0.2.1', userAgent: undefined, ja4: undefined },
    { id: 'beta', ip: '192.0.2.2', userAgent: undefined, ja4: undefined },
    { id: 'gamma', ip: '192.0.2.1', userAgent: undefined, ja4: undefined },
  ]);
  assert.equal(calls.length, 2);
});
