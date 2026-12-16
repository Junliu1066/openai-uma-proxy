import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertRemovable, beginReauthorization, catalogRevision, deleteLocalAccount, disableForRemoval, existingWorkspace, readAccounts, routingIdentity } from './accounts.mjs';
import { commitLogin } from './workspace-identity.mjs';
import { createHealth } from './health.mjs';
import { healthStore } from './health-store.mjs';
import { quotaAvailability } from './quota-availability.mjs';
import { installFixtureIdentity } from './workspace-fixture.mjs';

const cli = fileURLToPath(new URL('./accounts.mjs', import.meta.url));
const remove = root => spawnSync(process.execPath, [cli, '--root', root, 'remove', 'alpha'], { encoding: 'utf8', timeout: 5000 });
const unresolved = { code: 'unresolved_limit' };
const unavailable = { code: 'health_unavailable' };

function fixture(t, enabled = false) {
  const root = mkdtempSync(join(tmpdir(), 'removal-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'accounts.json'), JSON.stringify([{ id: 'alpha', port: 18400, enabled }]), { mode: 0o600 });
  installFixtureIdentity(root, 'alpha');
  const keys = join(root, 'admin-keys');
  mkdirSync(keys, { mode: 0o700 });
  for (const name of ['alpha', '.alpha.enc', '.beta.enc']) writeFileSync(join(keys, name), 'fixture', { mode: 0o600 });
  const owner = routingIdentity(root, 'alpha');
  assert.ok(owner);
  const fault = { id: 'alpha', owner, model: null, reason: 'rate', since: Date.now() - 60000,
    until: Date.now() - 10000, count: 1, version: randomUUID(), alternate: null, outcome: null, credential: null, leaseUntil: 0 };
  const intact = () => {
    assert.equal(readAccounts(root)[0].enabled, enabled);
    assert.equal(routingIdentity(root, 'alpha'), owner);
    for (const name of ['alpha', '.alpha.enc', '.beta.enc']) assert.equal(readFileSync(join(keys, name), 'utf8'), 'fixture');
    assert.ok(!existsSync(join(root, 'accounts', 'alpha', 'lock')));
    assert.ok(!existsSync(join(root, '.accounts.lock')));
  };
  return { root, keys, owner, fault, intact };
}

function switchingFixture(t) {
  const f = fixture(t);
  const row = { id: 'alpha', enabled: false, port: 18400, environment: { proxyPort: 17902, locale: 'en_US.UTF-8', timezone: 'UTC' } };
  writeFileSync(join(f.root, 'accounts.json'), JSON.stringify([row]));
  const original = join(f.root, 'accounts', 'alpha', 'auth', 'fixture.json');
  const before = readFileSync(original, 'utf8');
  function stage(workspace) {
    const record = JSON.parse(before);
    const claims = JSON.parse(Buffer.from(record.access_token.split('.')[1], 'base64url'));
    claims['https://api.openai.com/auth'].chatgpt_account_id = workspace;
    claims.exp = 4102444800;
    record.access_token = 'f.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.new';
    record.refresh_token = 'new-synthetic'; record.account_id = workspace;
    writeFileSync(join(f.root, 'accounts', 'alpha', 'lock', 'reauthorize', 'auth', 'next.json'), JSON.stringify(record), { mode: 0o600 });
  }
  const target = { id: 'other-workspace', plan: 'team' };
  const verify = (_, env, account_id) => ({ account_id, plan_type: 'team' });
  return { ...f, stage, target, verify, before, original };
}
for (const reason of ['rate', 'shared-quota', 'quota']) test(`换工作区前与保存前都检查未决 ${reason}；原身份仍可重新授权`, async t => {
  const f = switchingFixture(t);
  const store = healthStore(f.root);
  const fault = { ...f.fault, reason: reason === 'rate' ? 'rate' : 'quota', ...(reason === 'shared-quota' && { shared: true }) };
  const attempt = await beginReauthorization(f.root, 'alpha', f.target);
  try {
    f.stage(f.target.id);
    await assert.rejects(attempt.replace((...args) => {
      store.change(() => [fault]);
      return f.verify(...args);
    }, () => false), /限流|额度限制/);
    assert.equal(attempt.committed, false);
    assert.equal(readFileSync(f.original, 'utf8'), f.before);
  } finally { attempt.release(); }
  await assert.rejects(beginReauthorization(f.root, 'alpha', f.target), /限流|额度限制/);
  f.intact();
  const renew = await beginReauthorization(f.root, 'alpha');
  try {
    f.stage('fixture-workspace');
    await renew.replace(f.verify, () => false);
    assert.equal(renew.committed, true);
    assert.equal(routingIdentity(f.root, 'alpha'), f.owner);
    assert.deepEqual(store.read(), [fault]);
  } finally { renew.release(); }
});

test('直接保存工作区与终端授权发布都拒绝把故障遗留给其他身份', async t => {
  const f = switchingFixture(t);
  const dir = join(f.root, 'accounts', 'alpha');
  const stage = join(dir, 'stage');
  mkdirSync(stage, { mode: 0o700 });
  const data = JSON.parse(f.before);
  const claims = JSON.parse(Buffer.from(data.access_token.split('.')[1], 'base64url'));
  claims['https://api.openai.com/auth'].chatgpt_account_id = f.target.id;
  claims.exp = 4102444800;
  data.access_token = `a.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.new`;
  data.account_id = f.target.id;
  data.plan_type = 'team';
  writeFileSync(join(stage, 'staged.json'), JSON.stringify(data), { mode: 0o600 });
  await assert.rejects(existingWorkspace(f.root, 'alpha', async () => {
    assert.equal(existsSync(join(f.root, '.accounts.lock')), false);
    healthStore(f.root).change(() => [f.fault]);
    return data;
  }, false), unresolved);
  await assert.rejects(commitLogin(dir, stage, f.target.id, 'team', async () => data), unresolved);
  assert.equal(readFileSync(f.original, 'utf8'), f.before);
  f.intact();
});

test('升级后可以回到原限流工作区继续核实；不得移除、转到第三个身份或清账', async t => {
  const f = switchingFixture(t);
  const switchTo = async target => {
    const attempt = await beginReauthorization(f.root, 'alpha', { id: target, plan: 'team' });
    try {
      f.stage(target);
      const file = join(f.root, 'accounts', 'alpha', 'lock', 'reauthorize', 'auth', 'next.json');
      const data = JSON.parse(readFileSync(file, 'utf8'));
      data.refresh_token += '-' + target;
      writeFileSync(file, JSON.stringify(data));
      await attempt.replace(f.verify, () => false);
    } finally { attempt.release(); }
  };
  await switchTo(f.target.id);
  assert.notEqual(routingIdentity(f.root, 'alpha'), f.owner);
  const store = healthStore(f.root);
  store.change(() => [f.fault]); // state that predates the transition guard
  assert.throws(() => assertRemovable(f.root, 'alpha'), unresolved);
  await assert.rejects(switchTo('third-workspace'), unresolved);
  await switchTo('fixture-workspace');
  assert.equal(routingIdentity(f.root, 'alpha'), f.owner);
  assert.equal(createHealth({ root: f.root }).sharedProven(), true);
  assert.deepEqual(store.read(), [f.fault]);
});

test('过期未验证的限流阻止删除前停用，保持原清单版本', async t => {
  const { root, fault, intact } = fixture(t, true);
  const revision = catalogRevision(root);
  healthStore(root).change(() => [fault]);
  assert.throws(() => assertRemovable(root, 'alpha'), unresolved);
  await assert.rejects(disableForRemoval(root, 'alpha', revision), unresolved);
  assert.equal(catalogRevision(root), revision);
  intact();
});

test('等待清单锁期间新出现的限流在清理分组、密钥和授权之前复查，CLI 也不得移除', async t => {
  const { root, fault, intact } = fixture(t);
  assertRemovable(root, 'alpha');
  const lock = join(root, '.accounts.lock');
  mkdirSync(lock, { mode: 0o700 });
  const pending = deleteLocalAccount(root, 'alpha', () => assert.fail('unexpected detach'));
  healthStore(root).change(() => [fault]);
  rmdirSync(lock);
  await assert.rejects(pending, unresolved);
  const result = remove(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /限流/);
  assert.deepEqual(healthStore(root).read(), [fault]);
  intact();
});

test('独立额度故障保留身份及原作用域，不能因删除转为共享限制', async t => {
  const { root, owner, fault, intact } = fixture(t);
  fault.reason = 'quota';
  fault.until = null;
  healthStore(root).change(() => [fault]);
  const now = Date.now();
  assert.equal(quotaAvailability(root).record('alpha', owner, { limitReached: true }, now, now), true);
  const snapshot = () => createHealth({ root }).readSnapshot({ scopeQuota: true }).faults;
  assert.equal(snapshot()[0].accountOnly, true);
  await assert.rejects(deleteLocalAccount(root, 'alpha', () => assert.fail('unexpected detach')), unresolved);
  assert.equal(remove(root).status, 1);
  assert.equal(snapshot()[0].accountOnly, true);
  assert.deepEqual(healthStore(root).read(), [fault]);
  intact();
});

test('已匹配耗尽的隐藏额度仍不可删；仅同身份后续可用读数允许安全结算并注销', t => {
  const { root, owner, fault, intact } = fixture(t);
  const now = Date.now();
  fault.reason = 'quota';
  fault.until = now + 60000;
  healthStore(root).change(() => [fault]);
  const quota = quotaAvailability(root);
  const usage = percent => ({ planType: 'team', limitReached: percent === 100,
    primary: { windowSeconds: 18000, usedPercent: percent, resetAt: new Date(fault.until).toISOString() } });
  assert.equal(quota.record('alpha', owner, usage(100), now - 2000, now - 1000), true);
  assert.deepEqual(createHealth({ root }).snapshot(), []);
  assert.throws(() => assertRemovable(root, 'alpha'), unresolved);
  intact();
  assert.equal(quota.record('alpha', owner, usage(10), now, now), true);
  const result = remove(root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readAccounts(root), []);
  assert.deepEqual(healthStore(root).read(), []);
  assert.equal(routingIdentity(root, 'alpha'), owner);
});

for (const state of ['invalid', 'busy', 'needs-repair', 'invalid-row']) {
  test(`健康存储 ${state} 时管理和 CLI 都拒绝清理`, async t => {
    const { root, intact } = fixture(t);
    const dir = join(root, 'routing-health');
    healthStore(root).change(() => state === 'invalid-row' ? [{ id: 'beta' }] : []);
    if (state === 'invalid') writeFileSync(join(dir, 'faults.json'), 'not-json');
    if (state === 'busy' || state === 'needs-repair') mkdirSync(join(dir, state === 'busy' ? 'write.lock' : state));
    assert.throws(() => assertRemovable(root, 'alpha'), unavailable);
    await assert.rejects(deleteLocalAccount(root, 'alpha', () => assert.fail('unexpected detach')), unavailable);
    const result = remove(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /健康/);
    intact();
  });
}

test('签发锁被占用时不得清理；其他账号限流与本账号非限流故障不影响正常删除', async t => {
  const { root, keys, fault, intact } = fixture(t);
  const rows = [{ ...fault, id: 'beta' }, { ...fault, reason: 'auth', version: randomUUID() }];
  healthStore(root).change(() => rows);
  const lock = join(keys, '.alpha.lock');
  mkdirSync(lock, { mode: 0o700 });
  await assert.rejects(deleteLocalAccount(root, 'alpha', () => assert.fail('unexpected detach')), { code: 'key_busy' });
  intact();
  rmdirSync(lock);
  await deleteLocalAccount(root, 'alpha', () => assert.ok(existsSync(lock)));
  assert.deepEqual(readAccounts(root), []);
  assert.deepEqual(healthStore(root).read(), rows);
  for (const name of ['alpha', '.alpha.enc', '.alpha.lock']) assert.ok(!existsSync(join(keys, name)));
  assert.ok(existsSync(join(keys, '.beta.enc')));
  assert.equal(routingIdentity(root, 'alpha'), null);
});
