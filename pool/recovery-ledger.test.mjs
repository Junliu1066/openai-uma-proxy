import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHealth, failureOf } from './health.mjs';
import { startRecovery } from './recovery.mjs';

const id = 'alpha', model = 'test-model';
const config = { enabled: true, accounts: [id], models: [model], intervalMs: 60_000 };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'routing-health-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = () => 1000;
  const fresh = () => createHealth({ root, now });
  const health = fresh();
  const row = { id, enabled: true, port: 18401 };
  const fault = () => health.recordFailure(id, model, { reason: 'overload', until: now() });
  const worker = (probe, extra) => {
    const mgr = startRecovery({ health, accounts: () => [row], config, probe, ...extra });
    t.after(() => mgr.stop());
    return mgr;
  };
  return { root, fresh, health, row, fault, worker };
}
const answer = { success: true, status: 200, answer: '5', model };

test('manual recovery of an account connection fault requires a verified answer', async t => {
  const { health, worker } = fixture(t);
  health.recordFailure(id, model, { reason: 'connection', until: 1000 });
  assert.equal(health.snapshot()[0].model, null);
  const runner = worker(async () => answer);
  assert.equal((await runner.manual(id, model, async () => ({ ...answer, answer: '4' }))).restored, false);
  assert.equal(health.allowed(id, model), false);
  assert.equal((await runner.manual(id, model)).restored, true);
  assert.deepEqual(health.snapshot(), []);
});

test('expired fault survives a new owner; business traffic never acquires the probe', async t => {
  const { fault, fresh, worker } = fixture(t);
  fault();
  const h = fresh();
  for (const pooled of [true, false]) assert.equal(h.acquire(id, model, true, pooled), null);
  let sent = 0;
  await worker(async () => { sent++; return answer; }).runOnce();
  assert.equal(sent, 1);
  assert.ok(h.allowed(id, model));
});

test('late success never clears a new restriction, a manual disable, or an intervening catalog change', async t => {
  for (const action of ['disable', 'replace', 'new-rate', 'shutdown']) {
    const { health, fault, row, worker } = fixture(t);
    fault();
    let revision = 1;
    const entered = Promise.withResolvers(), reply = Promise.withResolvers();
    const runner = worker(() => { entered.resolve(); return reply.promise; }, { revision: () => revision });
    const p = runner.runOnce();
    await entered.promise; // The current scheduler starts its round in a microtask.
    assert.equal(health.beginProbe(id, model), null);
    if (action === 'disable') row.enabled = false;
    if (action === 'replace') revision++;
    if (action === 'new-rate') health.recordFailure(id, model, { reason: 'rate', until: 900_000 });
    if (action === 'shutdown') void runner.stop();
    reply.resolve(answer); await p;
    assert.equal(health.allowed(id, model), false);
  }
});

test('requires explicit allowlists and a verified response from the same model', async t => {
  const { health, fault, worker } = fixture(t);
  fault();
  for (const cfg of [null, '{bad', {}, { ...config, accounts: ['other'] }, { ...config, models: ['other'] }, { ...config, intervalMs: 1 }]) {
    let calls = 0;
    await worker(() => { calls++; }, { config: cfg }).runOnce();
    assert.equal(calls, 0);
  }
  for (const result of [{ ...answer, answer: '4' }, { ...answer, model: 'other' }, { success: false, status: null }]) {
    await worker(async () => result).runOnce();
    assert.equal(health.allowed(id, model), false);
  }
});

test('an auth fault needs credential rotation even after a restart, and no token is stored', t => {
  const { root } = fixture(t);
  let token = 'synthetic-secret-A';
  const make = () => createHealth({ root, now: () => 1, identity: () => 'a'.repeat(64), credential: () => token });
  make().recordFailure(id, model, { reason: 'auth' });
  const health = make();
  assert.ok(!readFileSync(join(root, 'routing-health', 'faults.json'), 'utf8').includes(token));
  assert.equal(health.beginProbe(id, model), null);
  token = 'synthetic-secret-B';
  assert.equal(health.acquire(id, model, true), null);
  health.beginProbe(id, model)(null, true);
  assert.equal(health.allowed(id, model), true);
});

test('provider deadlines dominate; model denial, indefinite quota and quality quarantine are never periodically probed', t => {
  for (const reason of ['model', 'quota', 'quality', 'rate']) {
    const { health } = fixture(t);
    const rate = failureOf(429, { error: { code: 'server_is_overloaded' } }, { 'retry-after': '600' }, 1000);
    assert.deepEqual(rate, { reason: 'rate', until: 601000, replay: false });
    if (reason === 'quality') health.quarantine(id, model);
    else health.recordFailure(id, model, reason === 'rate' ? rate : { reason });
    assert.equal(health.beginProbe(id, model), null);
    assert.equal(health.allowed(id, model), false);
    if (reason === 'quality') assert.equal(health.allowed(id, 'other'), true);
  }
});

test('only an exact quality revision can be released and concurrent upstream limits remain', t => {
  const { health } = fixture(t);
  health.quarantine(id, model);
  const version = health.snapshot()[0].version;
  health.recordFailure(id, model, { reason: 'rate', until: 4000 });
  assert.equal(health.releaseQuality(id, 'other', version), false);
  assert.equal(health.releaseQuality(id, model, 'stale'), false);
  assert.equal(health.releaseQuality(id, model, version), true);
  assert.deepEqual(health.snapshot().map(f => f.reason), ['rate']);
  assert.equal(health.releaseQuality(id, model, version), false);
});

test('transient busy reads recover, but an unrecordable failure leaves all owners closed', t => {
  const { health, fresh, root } = fixture(t);
  assert.equal(health.storageOK(), true);
  const lock = join(root, 'routing-health', 'write.lock');
  mkdirSync(lock, { mode: 0o700 });
  assert.equal(health.readSnapshot().storageOK, false);
  rmdirSync(lock);
  assert.equal(health.readSnapshot().storageOK, true);
  mkdirSync(lock, { mode: 0o700 });
  assert.equal(health.recordFailure(id, model, { reason: 'rate' }), false);
  rmdirSync(lock);
  assert.equal(fresh().storageOK(), false);
});

test('malformed or unsafe storage closes every account without publishing an empty replacement', t => {
  for (const damage of ['json', 'mode']) {
    const { health, root, fresh, fault } = fixture(t);
    fault();
    const path = join(root, 'routing-health', 'faults.json');
    if (damage === 'mode') chmodSync(path, 0o644); else writeFileSync(path, '[truncated');
    for (const h of [health, fresh()]) {
      assert.equal(h.allowed('other', model), false);
      assert.equal(h.storageOK(), false);
      assert.equal(h.beginProbe(id, model), null);
    }
  }
});

test('manual and scheduled recovery share one reservation and a newer failure wins', async t => {
  const { fault, health, worker } = fixture(t);
  fault();
  let calls = 0;
  const { promise, resolve: reply } = Promise.withResolvers();
  const runner = worker(() => { calls++; return promise; });
  const pending = runner.manual(id, model);
  assert.equal((await runner.manual(id, model)).restored, false);
  await runner.runOnce();
  assert.equal(calls, 1);
  health.recordFailure(id, model, { reason: 'overload', until: 900000 });
  reply(answer);
  assert.equal((await pending).restored, false);
  assert.equal(health.snapshot()[0].until, 900000);
});

test('429 正文结算写入超时不解除限制，其他进程也不能当作恢复', t => {
  const { health, fresh, root } = fixture(t);
  const finish = health.beginLimit(id, model, { reason: 'rate', until: 2000 });
  assert.equal(typeof finish, 'function');
  const lock = join(root, 'routing-health', 'write.lock');
  mkdirSync(lock, { mode: 0o700 });
  assert.equal(finish({ reason: 'quota', until: null }), false);
  rmdirSync(lock);
  for (const h of [health, fresh()]) {
    assert.equal(h.storageOK(), false);
    assert.equal(h.allowed('other', model), false);
    assert.equal(h.trialAccounts().size, 0);
  }
});
