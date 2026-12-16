import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import { createHealth } from '../pool/health.mjs';
import { startRecovery } from '../pool/recovery.mjs';
import { routingIdentity } from '../pool/account-identity.mjs';
import { quotaAvailability } from '../pool/quota-availability.mjs';
import { quotaStore } from '../pool/health-store.mjs';
import { installFixtureIdentity } from '../pool/workspace-fixture.mjs';
import { createResidentService } from '../runtime/resident.mjs';
import { createAdminService } from './service.mjs';
import { qualityFile } from './quality.mjs';
import { keyStore } from './keys.mjs';
import { createUsageChannel } from './web/refresh-channel.js';

const id = 'alpha', model = 'gpt-6.2-sol';
const sample = usedPercent => ({ planType: 'team', primary: { usedPercent }, limitReached: usedPercent === 100 });
const call = (service, action, fields = {}) => service.action({ action, ids: [id], ...fields });
function fixture(t, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'uma-unified-')));
  const rows = ['alpha', 'beta'].map((id, i) => ({ id, enabled: false, port: 19491 + i,
    environment: { proxyPort: 17781 + i, locale: 'en_US.UTF-8', timezone: 'UTC' } }));
  for (const { id } of rows) installFixtureIdentity(root, id);
  const record = join(root, 'accounts', id, 'auth', 'fixture.json');
  const state = { time: 1_800_000_000_000, authorized: true, used: 100, reads: 0 };
  const services = [];
  const now = () => state.time;
  const make = (extra = {}) => {
    const service = createAdminService({ root, now, accounts: () => rows, gatewayPort: 0,
      checkAuthorized: () => state.authorized, readQuota() { state.reads++; return sample(state.used); },
      openDefaultBrowser: () => true, accountPortFree: () => true,
      startChild: () => assert.fail('unexpected executor'), ...options, ...extra });
    services.push(service);
    return service;
  };
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    assert.equal(realpathSync(root), root);
    assert.ok(root.startsWith(join(realpathSync(tmpdir()), 'uma-unified-')));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, rows, now, state, record, make, service: make(), owner: routingIdentity(root, id) };
}

test('service, reopened reader and live UI channel agree after an independent reset; an old response cannot regress it', async t => {
  const f = fixture(t);
  const initial = (await f.service.state()).accounts[0];
  assert.ok(initial.usageScope && initial.usageScope !== f.owner);
  assert.equal(initial.usage, null);
  const old = (await call(f.service, 'usage')).results[0];
  assert.equal(old.usageScope, initial.usageScope);
  assert.equal(old.usage.primary.usedPercent, 100);
  const delay = Promise.withResolvers();
  const channel = createUsageChannel({ read: () => delay.promise, enabled: () => true, changed() {} });
  channel.reconcile(await f.service.state(), 0);
  const outstanding = channel.request(id);
  f.state.time += 61_000;
  f.state.used = 12;
  const resident = f.make();
  const fresh = (await call(resident, 'usage')).results[0];
  assert.notEqual(old.usageVersion, fresh.usageVersion);
  const latest = await f.service.state();
  channel.reconcile(latest, channel.revision());
  delay.resolve(old); await outstanding;
  assert.equal(channel.slot(id).row.usage.primary.usedPercent, 12);
  for (const row of [latest.accounts[0], (await f.make().state()).accounts[0]]) {
    assert.equal(row.usage.primary.usedPercent, 12);
    assert.equal(row.usageAt, f.now());
    assert.equal(row.usageVersion, fresh.usageVersion);
    assert.equal(row.usageScope, old.usageScope);
    assert.equal(JSON.stringify(row).includes(f.owner), false);
  }
  assert.equal(quotaAvailability(f.root).snapshot().get(id).get(f.owner), false);
  assert.equal(f.state.reads, 2);
  channel.stop();
});

test('old usage and quality results do not follow a reused alias or failed authorization', async t => {
  const f = fixture(t);
  const row = { at: f.now(), owner: f.owner, model, grade: '通过' };
  qualityFile(f.root, id, 'status', row);
  qualityFile(f.root, id, 'result', { ...row, first: { text: 'private-answer' }, second: { error: 'none' } });
  await call(f.service, 'usage');
  const previous = (await f.service.state()).accounts[0];
  assert.equal(previous.qualityResult.first.text, 'private-answer');
  assert.equal((await call(f.service, 'quality-result')).owner, undefined);
  f.state.authorized = false;
  const hidden = (await f.service.state()).accounts[0];
  assert.equal(hidden.usageScope, undefined);
  assert.equal(hidden.usage, null);
  assert.equal(hidden.qualityResult, undefined);
  assert.equal(await call(f.service, 'quality-result'), null);
  f.state.authorized = true;
  const data = JSON.parse(readFileSync(f.record, 'utf8'));
  const parts = data.access_token.split('.');
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  claims.sub = 'another-fixture';
  parts[1] = Buffer.from(JSON.stringify(claims)).toString('base64url');
  data.access_token = parts.join('.'); writeFileSync(f.record, JSON.stringify(data));
  const next = await f.service.state();
  assert.notEqual(next.accounts[0].usageScope, previous.usageScope);
  assert.equal(next.accounts[0].usage, null);
  assert.equal(await call(f.service, 'quality-result'), null);
  assert.ok(!JSON.stringify(next).includes('private-answer'));
});

test('a broken catalog degrades independently, cannot be overwritten, and tag policy remains closed', async t => {
  const f = fixture(t);
  await call(f.service, 'usage');
  for (const name of ['groups', 'tags']) {
    const file = join(f.root, `${name}.json`);
    writeFileSync(file, '{', { mode: 0o600 });
    const snapshot = await f.service.state();
    assert.equal(snapshot.accounts[0].usage.primary.usedPercent, 100);
    assert.ok(snapshot.catalogErrors[name]);
    assert.deepEqual(snapshot[name], []);
    await assert.rejects(call(f.service, name.slice(0, -1) + '-create', { ids: [], name: 'new' }));
    assert.equal(readFileSync(file, 'utf8'), '{');
    writeFileSync(file, '[]');
    assert.equal((await f.service.state()).catalogErrors, undefined);
  }
  quotaStore(f.root).change(rows => rows.map(row => ({ ...row, sample: null })));
  assert.equal((await f.service.state()).accounts[0].usage, null);
  assert.equal(quotaAvailability(f.root).snapshot().get(id).get(f.owner), true);
});

for (const ids of [[], [id]]) test(`concurrent issuance and stale revocation preserve the winning ${ids.length ? 'account' : 'pool'} key`, async t => {
  const { service } = fixture(t);
  const create = () => call(service, 'key-create', { ids, expectedVersion: null });
  const [first, second] = await Promise.allSettled([create(), create()]);
  assert.equal(first.status, 'fulfilled'); assert.equal(second.reason.code, 'key_changed');
  const issued = first.value.keys[0];
  const snapshot = await service.state();
  assert.equal(ids.length ? snapshot.keyVersions.accounts[id] : snapshot.keyVersions.pool, issued.version);
  assert.ok(!JSON.stringify(snapshot).includes(issued.key));
  await assert.rejects(call(service, 'key-revoke', { ids, expectedVersion: null }), { code: 'key_changed' });
  assert.equal((await call(service, 'key-view', { ids })).key, issued.key);
  await call(service, 'key-revoke', { ids, expectedVersion: issued.version });
  assert.equal((await call(service, 'key-view', { ids })).key, null);
});

test('same-turn legacy clients also capture their version before queuing', async t => {
  const { service } = fixture(t);
  const results = await Promise.allSettled([call(service, 'key-create'), call(service, 'key-create')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results[1].reason.code, 'key_changed');
});

test('stalled removal of alpha cannot prevent synchronous revocation of beta', { timeout: 3000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture(t, { accountPortFree: async () => { entered.resolve(); await release.promise; return true; },
    purgeAccount: () => f.rows.shift() });
  const { keys: [key] } = await call(f.service, 'key-create', { ids: ['beta'] });
  const confirmation = (await f.service.state()).accounts[0].removalToken;
  const removal = call(f.service, 'remove', { confirmation });
  try {
    await entered.promise;
    const revoke = call(f.service, 'key-revoke', { ids: ['beta'], expectedVersion: key.version });
    await flush();
    assert.equal(keyStore(f.root).authorize(key.key), undefined);
    await revoke;
  } finally { release.resolve(); await removal; }
});

test('unconfirmed domain restriction prevents removal before any destructive operation', async t => {
  const f = fixture(t, { disableAccount: assert.fail, purgeAccount: assert.fail });
  const health = createHealth({ root: f.root, now: f.now });
  health.recordFailure(id, model, { reason: 'rate', until: f.now() + 300_000 });
  f.rows[0].enabled = true;
  const state = await f.service.state();
  assert.match(state.domainLimit.message, /alpha/);
  assert.ok(!JSON.stringify(state).includes(f.owner));
  await assert.rejects(call(f.service, 'remove', { confirmation: state.accounts[0].removalToken }), { code: 'unresolved_limit' });
  assert.equal(f.rows[0].enabled, true);
  assert.equal(health.snapshot()[0].reason, 'rate');
});

for (const stage of ['checking', 'enabling']) test(`explicit disable wins over a late authorization while ${stage}`, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() { child.emit('exit', 143); } });
  const operations = [];
  const gate = async () => { entered.resolve(); await release.promise; return true; };
  const f = fixture(t, {
    checkAuthorized: () => stage === 'checking' ? gate() : true,
    startLogin() { queueMicrotask(() => child.stdout.write('https://auth.openai.com/oauth/authorize?state=synthetic\n')); return child; },
    async changeAccounts(action) {
      if (action === 'enable' && stage === 'enabling') await gate();
      operations.push(action); f.rows[0].enabled = action === 'enable'; return true;
    },
  });
  const row = f.rows.shift();
  await call(f.service, 'onboard');
  f.rows.unshift(row);
  child.emit('exit', 0); await entered.promise;
  const disabled = call(f.service, 'disable');
  await flush(); release.resolve(); await disabled;
  await f.service.finishLogins();
  assert.equal(f.rows[0].enabled, false);
  assert.equal(operations.at(-1), 'disable');
  if (stage === 'checking') assert.ok(!operations.includes('enable'));
});

test('manual auth recovery requires dispatch, unchanged credentials and a complete same-model answer', async t => {
  const f = fixture(t);
  const health = createHealth({ root: f.root, now: f.now });
  const row = { id, enabled: true, port: 19493 };
  const recovery = startRecovery({ health, accounts: () => [row], config: null, now: f.now });
  t.after(recovery.stop);
  const good = { success: true, status: 200, model, answer: '5' };
  const rotate = suffix => {
    const data = JSON.parse(readFileSync(f.record, 'utf8'));
    data.access_token = data.access_token.split('.').slice(0, 2).join('.') + '.' + suffix;
    writeFileSync(f.record, JSON.stringify(data));
  };
  health.recordFailure(id, model, { reason: 'auth' });
  assert.equal((await recovery.manual(id, model, assert.fail)).restored, false);
  rotate('new');
  assert.equal((await recovery.manual(id, model, async () => good)).restored, false);
  assert.equal((await recovery.manual(id, model, async ({ beforeSend }) => {
    assert.ok(beforeSend(row)); rotate('again'); return good;
  })).restored, false);
  assert.equal((await recovery.manual(id, model, async ({ beforeSend }) => {
    assert.ok(beforeSend(row)); return { ...good, model: 'wrong-model' };
  })).restored, false);
  assert.equal((await recovery.manual(id, model, async ({ beforeSend }) => {
    assert.ok(beforeSend(row)); return good;
  })).restored, true);
  assert.deepEqual(health.snapshot(), []);
});

test('a new peer rate arriving before auth dispatch vetoes send, and never clears either hold', async t => {
  const f = fixture(t);
  let token = 'old';
  const health = createHealth({ root: f.root, now: f.now, credential: () => token });
  health.recordFailure(id, model, { reason: 'auth' }); token = 'new';
  const lease = health.beginProbe(id, model, { requireModelFault: true });
  health.recordFailure('beta', model, { reason: 'rate', until: f.now() });
  assert.equal(lease.beforeSend(), false);
  assert.equal(lease(null, true), false);
  assert.deepEqual(health.snapshot().map(f => f.reason), ['auth', 'rate']);
});

test('opt-in benchmark is scheduled only for a live opted-in gateway and cancelled on close', async t => {
  let ticks = 0;
  const f = fixture(t, { benchmarkEnabled: true, scheduleBenchmark() { ticks++; } });
  await call(f.service, 'gateway-start', { ids: [] });
  assert.equal(ticks, 1);
  assert.equal((await f.service.state()).benchmarkEnabled, true);
  await call(f.service, 'gateway-stop', { ids: [] });
  assert.equal((await f.service.state()).benchmarkEnabled, false);
});

test('narrow resident startup never exposes management commands or starts a benchmark by label alone', async t => {
  const f = fixture(t, { scheduleBenchmark: assert.fail, benchmarkEnabled: false });
  const { tags } = await call(f.service, 'tag-create', { ids: [], name: '降智' });
  await call(f.service, 'tag-move', { tag: tags[0].id });
  const resident = createResidentService({ root: f.root, accounts: () => [], residentPool: true, gatewayPort: 0,
    recoverySchedule: () => {}, benchmarkEnabled: false, scheduleBenchmark: assert.fail });
  t.after(resident.close);
  await assert.rejects(call(resident, 'remove'));
  await resident.action({ action: 'gateway-start', ids: [] });
  assert.ok(resident.address().port > 0);
  assert.equal(typeof resident.state, 'undefined');
  resident.refreshResetQuotas();
  await resident.close();
  assert.equal(resident.address(), undefined);
});
