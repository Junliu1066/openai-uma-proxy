import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAdminService } from './service.mjs';
import { workspaceChoice } from './workspaces.mjs';
import { createHealth } from '../pool/health.mjs';

const action = { action: 'reauthorize', ids: ['alpha'] };
const save = (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
function credential(version, user = 'user1', account = 'team1') {
  const claims = { sub: user, jti: version, exp: Math.floor(Date.now() / 1000) + 3600,
    'https://api.openai.com/auth': { chatgpt_account_id: account, chatgpt_plan_type: 'team' } };
  return { type: 'codex', account_id: account, email: 'same@example.invalid',
    access_token: 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature',
    refresh_token: 'private-' + version };
}

async function fixture(t, verify) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'uma-renew-')));
  const gateway = createServer((req, res) => { res.writeHead(404); res.end(); });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const dir = join(root, 'accounts', 'alpha'), lock = join(dir, 'lock');
  const original = join(dir, 'auth', 'original.json');
  const staged = join(lock, 'reauthorize', 'auth', 'other-name.json');
  mkdirSync(join(dir, 'auth'), { recursive: true, mode: 0o700 });
  const row = { id: 'alpha', port: 19499, enabled: false,
    environment: { proxyPort: 17882, locale: 'en_US.UTF-8', timezone: 'UTC' } };
  const catalog = join(root, 'accounts.json');
  save(catalog, [row]);
  save(original, credential('old'));
  const before = readFileSync(original, 'utf8');
  const children = [], requests = [], browsers = [];
  const service = createAdminService({
    root, gatewayPort: gateway.address().port,
    // All browser selections stay inside the fixture.
    openDefaultBrowser: async () => { browsers.push('default'); return true; },
    openBrowser: () => { browsers.push('chrome'); return { ready: Promise.resolve({ opened: true }), closed: Promise.resolve() }; },
    openIncognito: () => { browsers.push('incognito'); return { ready: Promise.resolve(true), closed: Promise.resolve() }; },
    accountPortFree: () => true,
    checkAuthorized: () => true, // The old file always passes, including after failed OAuth.
    startReauthorization() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.kill = () => child.emit('exit', 143);
      children.push(child);
      queueMicrotask(() => child.stdout.write('https://auth.openai.com/oauth/authorize?state=synthetic\n'));
      return child;
    },
    verifyWorkspace: verify ?? ((record, env, target) => workspaceChoice(record, env, target, async (path, options) => {
      requests.push([options.proxy, options.accountId]);
      const account = { account_id: 'team1', plan_type: 'team' };
      return path.includes('/accounts/check/') ? { accounts: [{ account }] } : account;
    })),
  });
  t.after(async () => {
    await service.close();
    gateway.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function finish(status = 0) {
    children.at(-1).emit('exit', status);
    await service.finishLogins();
    const state = await service.state();
    assert.doesNotMatch(JSON.stringify(state), /private-old|private-new|private-error/);
    assert.equal(existsSync(lock), false);
    return state.logins[0];
  }
  return { root, service, finish, original, staged, before, lock, requests, children, browsers, catalog, row };
}

for (const browser of ['default', 'chrome', 'incognito']) {
  test(`重新授权接受管理台选择的浏览器：${browser}`, async t => {
    const f = await fixture(t);
    const [login] = (await f.service.action({ ...action, browser })).logins;
    assert.equal(login.reauthorizing, true);
    assert.deepEqual(f.browsers, [browser]);
  });
}

test('管理台切换工作区遇未确认限流时返回冲突，不启动授权、不覆盖原记录', async t => {
  const f = await fixture(t, (record, env, target) => workspaceChoice(record, env, target, async () => ({
    accounts: [{ account: { account_id: 'team2', plan_type: 'team' } }],
  })));
  const health = createHealth({ root: f.root });
  health.recordFailure('alpha', 'model', { reason: 'rate', until: Date.now() - 1 });
  const result = await f.service.action({ action: 'workspace-list', id: 'alpha' });
  assert.equal(result.status, 'preview');
  assert.equal(result.choices[0].needsLogin, true);
  await assert.rejects(f.service.action({ action: 'workspace-switch', id: 'alpha', workspaceId: 'team2' }),
    { status: 409, code: 'unresolved_limit' });
  assert.equal(f.children.length, 0);
  assert.equal(existsSync(f.lock), false);
  assert.equal(readFileSync(f.original, 'utf8'), f.before);
  assert.equal(health.snapshot()[0].reason, 'rate');
});

test('工作区阻断标记异常时重新授权不发布新凭证，保留原记录与停用意图', async t => {
  const f = await fixture(t);
  await f.service.action(action);
  save(f.staged, credential('new'));
  mkdirSync(join(f.root, 'accounts', 'alpha', 'workspace-blocked'), { mode: 0o700 });
  const result = await f.finish();
  assert.equal(result.phase, 'failed');
  assert.match(result.message, /已保留原授权记录/);
  assert.equal(readFileSync(f.original, 'utf8'), f.before);
  assert.equal(JSON.parse(readFileSync(f.catalog, 'utf8'))[0].enabled, false);
});

test('重新授权拒绝无效浏览器和额外字段，其他严格操作不接受 browser', async t => {
  const f = await fixture(t);
  for (const input of [
    { ...action, browser: 'safari' }, { ...action, browser: null },
    { ...action, browser: 'default', proxyPort: 17890 },
    { action: 'codex-cli', ids: ['unregistered'], browser: 'default' },
  ]) {
    await assert.rejects(f.service.action(input), { status: 400, code: 'invalid_action' });
  }
  assert.equal(f.children.length, 0);
  assert.deepEqual(f.browsers, []);
  assert.equal(existsSync(f.lock), false);
});

test('仅在新授权通过原用户和官方工作区核对后替换，保留原文件名、权限和停用状态', async t => {
  const f = await fixture(t);
  const first = f.service.action(action);
  await assert.rejects(f.service.action(action), /已有授权/);
  const [login] = (await first).logins;
  assert.equal(login.reauthorizing, true);
  assert.ok(login.attemptId);
  save(f.staged, credential('new'));
  assert.equal(readFileSync(f.original, 'utf8'), f.before);
  assert.equal((await f.finish()).phase, 'done');
  assert.equal(JSON.parse(readFileSync(f.original)).refresh_token, 'private-new');
  assert.equal(statSync(f.original).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(f.catalog)), [f.row]);
  assert.deepEqual(f.requests, Array(2).fill(['http://127.0.0.1:17882', 'team1']));
});

for (const [reason, record, status] of [
  ['没有新记录', null, 0],
  ['授权进程失败', credential('new'), 1],
  ['同邮箱但不同用户', credential('new', 'user2'), 0],
  ['不同工作区', credential('new', 'user1', 'other'), 0],
  ['用户身份缺失', credential('new', ''), 0],
  ['旧刷新凭证', { ...credential('new'), refresh_token: 'private-old' }, 0],
]) {
  test(reason + '时保留原记录并清理临时目录', async t => {
    const f = await fixture(t);
    await f.service.action(action);
    if (record) save(f.staged, record);
    assert.equal((await f.finish(status)).phase, 'failed');
    assert.equal(readFileSync(f.original, 'utf8'), f.before);
    assert.deepEqual(f.requests, []);
  });
}

test('官方核对失败时保留原记录，错误不泄漏上游内容', async t => {
  const f = await fixture(t, async () => { throw Error('private-error'); });
  await f.service.action(action);
  save(f.staged, credential('new'));
  assert.equal((await f.finish()).phase, 'failed');
  assert.equal(readFileSync(f.original, 'utf8'), f.before);
});

test('只允许取消对应尝试，核对期间取消也能阻止替换', async t => {
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { resume = resolve; });
  const f = await fixture(t, async () => { entered(); await waiting; return { account_id: 'team1', plan_type: 'team' }; });
  const [login] = (await f.service.action(action)).logins;
  const cancel = { ...action, action: 'cancel-reauthorize', attemptId: login.attemptId };
  await assert.rejects(f.service.action({ ...cancel, attemptId: 'stale' }), /已结束或已更新/);
  save(f.staged, credential('new'));
  f.children[0].emit('exit', 0);
  await started;
  const canceled = f.service.action(cancel);
  resume();
  const [result] = (await canceled).logins;
  assert.equal(result.phase, 'failed');
  assert.match(result.message, /已取消/);
  assert.equal(readFileSync(f.original, 'utf8'), f.before);
  assert.equal(existsSync(f.lock), false);
});

test('取消浏览器授权后重试，过期取消请求无法终止新尝试', async t => {
  const f = await fixture(t);
  const [first] = (await f.service.action(action)).logins;
  const cancel = { ...action, action: 'cancel-reauthorize', attemptId: first.attemptId };
  assert.equal((await f.service.action(cancel)).logins[0].phase, 'failed');
  const [second] = (await f.service.action(action)).logins;
  assert.notEqual(first.attemptId, second.attemptId);
  await assert.rejects(f.service.action(cancel), /已结束或已更新/);
  await f.service.action({ ...cancel, attemptId: second.attemptId });
  assert.equal(readFileSync(f.original, 'utf8'), f.before);
  assert.equal(existsSync(f.lock), false);
});

test('拒绝启用中、已上锁的账号，保留其他进程持有的锁', async t => {
  const f = await fixture(t);
  save(f.catalog, [{ ...f.row, enabled: true }]);
  await assert.rejects(f.service.action(action), /停用/);
  save(f.catalog, [f.row]);
  mkdirSync(f.lock, { mode: 0o700 });
  await assert.rejects(f.service.action(action), /锁定/);
  assert.equal(existsSync(f.lock), true);
  assert.equal(f.children.length, 0);
});

test('原记录被并发更新时保留最新内容', async t => {
  const f = await fixture(t);
  await f.service.action(action);
  save(f.staged, credential('new'));
  const changed = credential('concurrent');
  save(f.original, changed);
  assert.equal((await f.finish()).phase, 'failed');
  assert.deepEqual(JSON.parse(readFileSync(f.original)), changed);
});
