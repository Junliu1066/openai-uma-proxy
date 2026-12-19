import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHealth, failureOf } from './health.mjs';
import { healthStore } from './health-store.mjs';
import { quotaAvailability } from './quota-availability.mjs';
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

function quotaFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'idle-quota-ledger-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  let time = 1_700_000_000_000;
  const identity = () => '1'.repeat(64);
  const now = () => time;
  const open = () => createHealth({root, now, identity});
  const publish = (start = time) => {
    const window = windowSeconds => ({windowSeconds, usedPercent:10,
      resetAt:new Date(time + windowSeconds * 1000).toISOString()});
    assert.ok(quotaAvailability(root).record(id, identity(), {planType:'team', limitReached:false,
      primary:window(18000), secondary:window(604800)}, start, time));
  };
  assert.ok(open().recordFailure(id, model, {reason:'quota', until:time}));
  time++;
  publish();
  const candidate = () => open().idleQuotaCandidate(id, model);
  const take = (proof = candidate()) => open().beginIdleQuotaTrial(id, model, proof);
  return {root, open, publish, now, advance: n => { time += n; }, candidate, take};
}

test('额度独占：另一进程不可抢租，放弃不消费，已派发后崩溃仍需新证明', t => {
  const f = quotaFixture(t);
  const child = action => execFileSync(process.execPath, ['--input-type=module','-e', `
    import { createHealth } from '${new URL('./health.mjs', import.meta.url).href}';
    const health = createHealth({root:process.argv[1], identity:()=>'1'.repeat(64), now:()=>${f.now()}});
    const proof = health.idleQuotaCandidate('${id}', '${model}');
    const finish = proof && health.beginIdleQuotaTrial('${id}', '${model}', proof);
    console.log(!finish ? 'blocked' : process.argv[2] === 'send' && finish.beforeSend() ? 'sent' : 'reserved');
  `, f.root, action], {encoding:'utf8', timeout:5000}).trim();
  const first = f.take();
  assert.equal(child('send'), 'blocked');
  assert.equal(f.open().beginTrial(id, model), null);
  assert.equal(first(null, false), false);
  assert.equal(child('hold'), 'reserved');
  assert.equal(child('send'), 'sent');
  f.advance(60_000);
  assert.equal(f.candidate(), null);
  f.publish();
  const next = f.take();
  assert.ok(next.beforeSend());
  assert.equal(next.beforeSend(), false);
  assert.ok(next(null, true));
  assert.deepEqual(f.open().snapshot(), []);
});

test('额度独占：在途查询不能为失败后的下一次复测提供证明', t => {
  const f = quotaFixture(t);
  const [prior] = healthStore(f.root).read();
  for (const delay of [60_000, 120_000]) {
    const finish = f.take();
    assert.ok(finish.beforeSend());
    const sentAt = f.now();
    f.advance(900);
    assert.equal(finish(null, false), false);
    const [row] = healthStore(f.root).read();
    assert.equal(row.until, prior.until);
    assert.equal(row.version, prior.version);
    assert.equal(row.count, prior.count);
    f.advance(delay);
    f.publish(sentAt + 10);
    assert.equal(f.candidate(), null);
    f.publish();
    assert.ok(f.candidate());
  }
});

test('额度独占：新证明不能缩短自结算起的退避，进程重开也一样', t => {
  const f = quotaFixture(t);
  for (const delay of [60_000, 120_000, 240_000, 480_000, 600_000, 600_000]) {
    const finish = f.take();
    assert.ok(finish.beforeSend());
    f.advance(1_000);
    assert.equal(finish(null, false), false);
    f.advance(delay - 1);
    f.publish();
    assert.equal(f.candidate(), null);
    f.advance(1);
    assert.ok(f.candidate());
  }
});

test('额度独占：退避元数据损坏只停后台发题，不污染真实恢复与账本', t => {
  const f = quotaFixture(t);
  const store = healthStore(f.root);
  f.advance(100_000);
  f.publish();
  for (const invalid of [{readingVersion:'broken'}, {at:f.now()-99_999.5}, {count:0}, {nextAt:1}, {nextAt:{toString:null}}]) {
    store.change(([row]) => [{ ...row, idleQuota:{readingVersion:'01234567-89ab-4def-89ab-0123456789ab',
      count:1, at:f.now()-100_000, nextAt:f.now()-40_000, ...invalid} }]);
    assert.equal(f.candidate(), null);
    assert.equal(f.open().storageOK(), true);
  }
  const real = f.open().beginTrial(id, model);
  assert.ok(real.beforeSend());
  assert.ok(real(null, true));
});

test('额度独占：结算前后台记录损坏不遗留写锁，坏记录不能恢复', t => {
  for (const field of ['at', 'count', 'nextAt']) {
    const f = quotaFixture(t), store = healthStore(f.root);
    const finish = f.take();
    assert.ok(finish.beforeSend());
    store.change(rows => {
      rows[0].idleQuota[field] = {toString:null};
      return rows;
    });
    assert.equal(finish(null, true), false);
    const reopened = f.open();
    assert.equal(reopened.storageOK(), true);
    assert.deepEqual(store.read()[0].idleQuota[field], {toString:null});
    assert.equal(reopened.snapshot()[0].probing, false);
    const real = reopened.beginTrial(id, model);
    assert.ok(real.beforeSend());
    assert.ok(real(null, true));
  }
});

test('额度独占：同身份额度版本变更不能吞掉本次试题的 403', t => {
  const f = quotaFixture(t), finish = f.take();
  assert.ok(finish.beforeSend());
  const h = f.open();
  assert.ok(h.recordFailure(id, model, {reason:'quota', until:f.now()+90_000}));
  assert.equal(finish(failureOf(403, null, {}, f.now()), false), false);
  assert.equal(h.snapshot().find(row => row.reason === 'quota').until, f.now()+90_000);
  f.advance(90_000);
  const other = h.beginTrial(id, 'other');
  assert.ok(other.beforeSend());
  assert.ok(other(null, true));
  assert.equal(h.allowed(id, model), false);
  assert.deepEqual(h.snapshot().map(row => [row.reason, row.model]), [['model', model]]);
});

test('额度独占：发送前新读数、到期合并记录和未结算拒绝均不能沿用旧许可', t => {
  const f = quotaFixture(t);
  const first = f.candidate();
  assert.equal(f.open().beginIdleQuotaTrial(id, 'different', first), null);
  const hold = f.take(first);
  f.publish();
  assert.equal(hold.current(), false);
  assert.equal(hold.beforeSend(), false);
  assert.equal(hold(null, true), false);
  assert.equal(f.take(first), null);
  assert.ok(f.candidate());
  const settle = f.open().beginLimit(id, model, {reason:'quota', until:f.now()});
  assert.equal(f.candidate(), null);
  settle();
  f.advance(1);
  f.publish();
  assert.equal(f.candidate(), null);
  assert.ok(f.open().trialAccounts().has(id));
});

test('额度独占：在途域变化否决旧成功，不吞同身份的新拒绝', t => {
  for (const reason of ['success', 'model', 'quota']) {
    const f = quotaFixture(t);
    const finish = f.take();
    assert.ok(finish.beforeSend());
    const h = f.open();
    if (reason === 'quota') h.recordFailure(id, model, {reason:'quota', until:f.now()+90_000});
    else h.recordFailure('beta', model, {reason:'rate', until:f.now()+90_000});
    assert.equal(finish(reason === 'model' ? {reason:'model'} : null, reason !== 'model'), false);
    const faults = h.snapshot();
    assert.ok(faults.every(row => !row.probing));
    assert.ok(faults.some(row => row.reason === 'quota'));
    assert.ok(faults.some(row => row.until === f.now()+90_000));
    assert.equal(faults.some(row => row.reason === 'model'), reason === 'model');
  }
});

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
