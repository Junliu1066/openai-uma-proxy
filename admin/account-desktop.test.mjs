import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { DesktopError } from './desktop-launch.mjs';
import { createAdminService } from './service.mjs';

function credential(user = 'user-alpha', workspace = 'team-alpha', subject = 'subject-alpha') {
  const claims = { sub: subject, 'https://api.openai.com/auth': {
    chatgpt_user_id: user, chatgpt_account_id: workspace, chatgpt_plan_type: 'team',
  } };
  return {
    type: 'codex', account_id: workspace, email: 'same@example.invalid',
    access_token: 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature',
    refresh_token: 'synthetic-private-refresh',
  };
}

async function fixture(t, launch, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'uma-desktop-action-')));
  const dir = join(root, 'accounts', 'alpha', 'auth');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const save = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  const row = { id: 'alpha', enabled: false, port: 18400,
    environment: { proxyPort: 17883, locale: 'en_US.UTF-8', timezone: 'UTC' } };
  const file = join(dir, 'credential.json');
  const bind = record => save(file, record);
  const catalog = rows => save(join(root, 'accounts.json'), rows);
  bind(credential());
  catalog([row]);
  const requests = [], calls = [];
  const gateway = createServer((req, res) => { requests.push(req.headers.authorization); res.writeHead(404).end(); });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const service = createAdminService({
    root, gatewayPort: gateway.address().port, checkAuthorized: () => true,
    desktopLauncher: {
      launch(input) { calls.push(input); return launch(input); },
      async close() {},
    },
    openCodex: () => assert.fail('桌面不得走模型网关启动路径'),
    ...options,
  });
  t.after(async () => {
    await service.close();
    gateway.close();
    rmSync(root, { recursive: true, force: true });
  });
  const open = extra => service.action({ action: 'codex-desktop', ids: ['alpha'], ...extra });
  const status = async () => (await service.state()).desktopLaunches[0];
  return { service, open, status, calls, requests, bind, catalog, row, file };
}

test('停用账号无需网关即可独立准备桌面，等待期间管理台可用，提交与启动结果分开', async t => {
  const waiting = Promise.withResolvers();
  const f = await fixture(t, () => waiting.promise);
  const before = readFileSync(f.file);
  try {
    const entry = await f.open();
    assert.equal(entry.phase, 'pending');
    assert.equal(entry.requested, undefined);
    assert.deepEqual(f.requests, []);
    const { userId, subject, workspaceId, port, forceLogin } = f.calls[0];
    assert.deepEqual({ userId, subject, workspaceId, port, forceLogin },
      { userId: 'user-alpha', subject: 'subject-alpha', workspaceId: 'team-alpha', port: 17883, forceLogin: false });
    assert.doesNotMatch(JSON.stringify(f.calls[0]), /synthetic-private-refresh|access_token/);
    assert.deepEqual(await f.status(), entry);
    await assert.rejects(f.open(), { code: 'desktop_busy' });
    await assert.rejects(f.service.action({ action: 'reauthorize', ids: ['alpha'] }), { code: 'desktop_busy' });
    await assert.rejects(f.service.action({ action: 'set-failover', enabled: false }),
      { status:409, code:'failover_not_controlled' });
    // A local action still completes while desktop login is pending.
    assert.equal((await f.service.action({action:'tag-create',name:'fixture'})).tags[0].name,'fixture');
    assert.equal(f.calls.length, 1);
    waiting.resolve({ requested: true, alreadyRunning: false });
    await tick();
    const result = await f.status();
    assert.equal(result.attemptId, entry.attemptId);
    assert.equal(result.phase, 'requested');
    assert.doesNotMatch(JSON.stringify(result), /subject-alpha|user-alpha|team-alpha|17883|synthetic-private/);
    assert.deepEqual(readFileSync(f.file), before);
    assert.ok(f.requests.every(header => !header));
  } finally { waiting.resolve({ requested: true }); }
});

test('拒绝注入身份、代理、多个账号及未经确认的重登，无法识别身份时拒绝打开', async t => {
  const f = await fixture(t, () => assert.fail('不得启动'));
  for (const extra of [{ userId: 'other' }, { port: 9999 }, { ids: ['alpha', 'beta'] }, { forceLogin: 'yes' }]) {
    await assert.rejects(f.open(extra), { code: 'invalid_action' });
  }
  await assert.rejects(f.open({ forceLogin: true }), { code: 'stale_login' });
  f.bind(credential(''));
  await assert.rejects(f.open(), { code: 'account_not_ready' });
  f.bind({ ...credential(), account_id: 'other' });
  await assert.rejects(f.open(), { code: 'account_not_ready' });
  f.catalog([{ id: 'alpha', enabled: false, port: 18400 }]);
  await assert.rejects(f.open(), { code: 'egress_not_bound' });
  assert.equal(f.calls.length, 0);
});

test('已明确选择的工作区优先，只有桌面登录失效后允许同身份主动重登', async t => {
  const f = await fixture(t, input => {
    if (!input.forceLogin) throw new DesktopError('desktop_relogin');
    return { requested: true, alreadyRunning: true };
  });
  f.bind({ ...credential(), account_id: 'selected', uma_workspace_selected: true });
  await assert.rejects(f.open());
  assert.equal(f.calls.length, 0);
  f.bind({ ...credential('user-alpha', 'selected'), uma_workspace_selected: true });
  await f.open();
  await tick();
  assert.equal((await f.status()).code, 'desktop_relogin');
  assert.equal(f.calls[0].workspaceId, 'selected');
  await f.open({ forceLogin: true });
  await tick();
  assert.equal((await f.status()).alreadyRunning, true);
  await assert.rejects(f.open({ forceLogin: true }), { code: 'stale_login' });
  await f.open();
  await tick();
  f.bind(credential('replacement'));
  await assert.rejects(f.open({ forceLogin: true }), { code: 'stale_login' });
  assert.equal((await f.status()).code, 'account_changed');
});

for (const change of ['user', 'subject', 'workspace', 'proxy', 'remove']) {
  test('等待期间绑定变化阻止迟到启动结果 ' + change, async t => {
    const waiting = Promise.withResolvers();
    const f = await fixture(t, async input => {
      await waiting.promise;
      input.ensureCurrent();
      return { requested: true };
    });
    try {
      await f.open();
      if (change === 'user') f.bind(credential('another'));
      if (change === 'subject') f.bind(credential('user-alpha', 'team-alpha', 'another'));
      if (change === 'workspace') f.bind(credential('user-alpha', 'another'));
      if (change === 'proxy') f.catalog([{ ...f.row, environment: { ...f.row.environment, proxyPort: 17884 } }]);
      if (change === 'remove') f.catalog([]);
    } finally { waiting.resolve(); }
    await tick();
    assert.equal(f.calls[0].signal.aborted, true);
    if (change === 'remove') f.catalog([f.row]);
    assert.equal((await f.status()).code, 'account_changed');
  });
}

test('超时中止准备，迟到结果不能覆盖失败状态', async t => {
  const f = await fixture(t, async ({ signal }) => {
    await once(signal, 'abort');
    return { requested: true };
  }, { desktopTimeoutMs: 20 });
  await f.open();
  const { signal } = f.calls[0];
  if (!signal.aborted) await once(signal, 'abort');
  await tick();
  assert.equal((await f.status()).code, 'desktop_timeout');
});

test('未知异常和缺少明确启动响应均不报成功，隐藏敏感错误', async t => {
  let count = 0;
  const f = await fixture(t, () => {
    if (!count++) throw Error('synthetic-private-refresh');
    return {};
  });
  for (let i = 0; i < 2; i++) {
    await f.open();
    await tick();
    const result = await f.status();
    assert.equal(result.phase, 'failed');
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private-refresh/);
  }
});
