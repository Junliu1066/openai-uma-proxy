import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gateway } from './gateway.mjs';
import { createHealth } from './health.mjs';
import { healthStore, recoveryStore } from './health-store.mjs';
import { createPolicy } from './policy.mjs';
import { recoveryBudget } from './recovery-budget.mjs';
import { quotaAvailability } from './quota-availability.mjs';
import { startRecovery } from './recovery.mjs';

const minute = 60_000;
const hour = 60 * minute;
const initial = 1_700_000_000_000;
const model = 'gpt-6.2-sol';
const second = 'gpt-6.3-astra';
const identity = id => (id === 'alpha' ? 'a' : 'b').repeat(64);

function privateRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'uma-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('rolling probe limits survive restarts, clock rollback and switching off and on', t => {
  const root = privateRoot(t);
  let time = initial;
  const open = () => recoveryBudget(root, () => time);
  assert.equal(open().reserve(), false);
  open().setEnabled(true);
  for (let batch = 0; batch < 4; batch++) {
    for (let slot = 0; slot < 6; slot++) {
      time = initial + batch * hour + slot * minute;
      assert.equal(open().reserve(), true);
      assert.equal(open().reserve(), false);
    }
    time = initial + (batch + 1) * hour - 1;
    assert.equal(open().reserve(), false);
    assert.equal(open().status().lastHour, 6);
  }
  open().setEnabled(false);
  open().setEnabled(true);
  assert.equal(open().status().lastDay, 24);
  time = initial - 1;
  assert.equal(open().reserve(), false);
  time = initial + 24 * hour - 1;
  assert.equal(open().reserve(), false);
  time++;
  assert.equal(open().reserve(), true);
  assert.equal(open().status().lastDay, 24);
  assert.equal(statSync(join(root, 'routing-recovery', 'budget.json')).mode & 0o777, 0o600);
});

test('two processes contending for the last hourly reservation cannot both spend it', async t => {
  const root = privateRoot(t);
  let time = initial;
  const budget = recoveryBudget(root, () => time);
  budget.setEnabled(true);
  for (let i = 0; i < 5; i++) {
    assert.ok(budget.reserve());
    time += minute;
  }
  const script = `
    import { recoveryBudget } from '${new URL('./recovery-budget.mjs', import.meta.url).href}';
    console.log(recoveryBudget(process.argv[1], () => ${time}).reserve());
  `;
  const launch = () => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script, root], { timeout: 5000 });
  const results = await Promise.all([launch(), launch()]);
  assert.deepEqual(results.map(r => r.stdout.trim()).sort(), ['false', 'true']);
  assert.equal(budget.status().lastHour, 6);
});

test('corrupt consent or meter data fails closed without erasing history', t => {
  const root = privateRoot(t);
  const store = recoveryStore(root);
  const invalid = [{ enabled: true, attempts: [123, -1] }];
  store.change(() => invalid);
  assert.throws(() => recoveryBudget(root).status(), /记录无效/);
  assert.deepEqual(store.read(), invalid);
});

function answer(res, name, text = '5') {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    model: name, status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  }));
}

async function fixture(t, options = {}) {
  const root = privateRoot(t);
  let time = initial, tick;
  const now = () => time;
  const calls = [], events = [];
  const listener = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push(body);
    if (options.reply) {
      await options.reply(res, body, calls.length);
    } else {
      answer(res, body.model);
    }
  });
  for (let port = 19100; port < 19130; port++) {
    listener.listen(port, '127.0.0.1');
    try {
      await once(listener, 'listening');
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') {
        throw error;
      }
    }
  }
  assert.ok(listener.listening);
  const row = { id: 'alpha', port: listener.address().port, enabled: true };
  const health = createHealth({ root, identity, now });
  const budget = recoveryBudget(root, now);
  budget.setEnabled(true);
  const instance = {};
  const policy = createPolicy({ root, now, config: options.policy ?? {} });
  const proxy = gateway({
    root, now, identity, health, policy, persistBindings: true, accounts: () => [row],
    backendKey: () => 'local-fixture', qualityConfig: null, recoveryConfig: options.config,
    poolAvailable: () => options.available !== false, quotaHint: () => options.headroom ?? 100,
    quotaForecast: options.forecast,
    modelRecovery: { instance: () => instance },
    residentRecovery: {
      connectionModel: model,
      authorized: options.authorized ?? (() => true),
      report: outcome => events.push(outcome),
      schedule(callback, wait) {
        assert.equal(wait, minute);
        tick = callback;
      },
    },
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  async function close() {
    if (proxy.listening) {
      await new Promise(resolve => proxy.close(resolve));
    }
    await proxy.probesStopped;
  }
  t.after(async () => {
    await close();
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  });
  const fault = (reason, name = model, until = time, id = 'alpha') => {
    assert.ok(health.recordFailure(id, name, { reason, until }));
  };
  return { root, now, advance: ms => { time += ms; }, tick: () => tick?.(), row, calls, health,
    budget, fault, proxy, events, close };
}

test('到期未配对额度先自动重读，再由原账号一次复测恢复，无需用户流量', async t => {
  const reads = [];
  const f = await fixture(t, {forecast: row => reads.push(row.id)});
  const store = quotaAvailability(f.root);
  store.snapshot();
  f.fault('quota', model, initial + minute);
  await f.tick();
  assert.deepEqual(reads, []);
  f.advance(minute);
  await f.tick();
  assert.deepEqual(reads, ['alpha']);
  assert.equal(f.calls.length, 0);
  const window = windowSeconds => ({windowSeconds, usedPercent:12,
    resetAt:new Date(f.now()+windowSeconds*1000).toISOString()});
  const usage = {limitReached:false, planType:'team', primary:window(18000), secondary:window(604800)};
  const publish = value => store.record('alpha',identity('alpha'),value,f.now(),f.now());
  assert.ok(publish({...usage, secondary:null}));
  await f.tick();
  assert.equal(f.calls.length, 0);
  f.advance(1000);
  assert.ok(publish(usage));
  await f.tick();
  await f.tick();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.events, ['restored']);
  assert.deepEqual(f.health.snapshot(), []);
  assert.equal(f.budget.status().lastDay, 1);
});

function publishQuota(f, started = f.now(), exhausted = false) {
  const window = windowSeconds => ({ windowSeconds, usedPercent:exhausted ? 100 : 12,
    resetAt:new Date(f.now() + windowSeconds * 1000).toISOString() });
  const usage = { planType:'team', limitReached:exhausted, primary:window(18000), secondary:window(604800) };
  assert.ok(quotaAvailability(f.root).record('alpha', identity('alpha'), usage, started, f.now()));
}

for (const [reason, name] of [['temporary', null], ['overload', null], ['connection', null], ['temporary', model]]) {
  test(`后台额度复测不合并 ${reason}/${name}，真实命名请求仍能恢复`, async t => {
    const f = await fixture(t);
    f.fault('quota');
    f.fault(reason, name);
    f.advance(1);
    publishQuota(f);
    await f.tick();
    assert.equal(f.calls.length, 0);
    assert.equal(f.budget.status().lastDay, 0);
    assert.deepEqual(f.health.snapshot().map(row => row.reason), ['quota', reason]);
    const real = f.health.beginTrial('alpha', model, undefined, {scopeQuota:true});
    assert.ok(real.beforeSend());
    assert.ok(real(null, true));
    assert.deepEqual(f.health.snapshot(), []);
  });
}

test('后台额度成功只清该额度，保留另一模型的故障', async t => {
  const f = await fixture(t);
  f.fault('quota');
  f.fault('temporary', second);
  f.advance(1);
  publishQuota(f);
  await f.tick();
  assert.deepEqual(f.calls.map(call => call.model), [model]);
  assert.deepEqual(f.events, ['restored']);
  assert.deepEqual(f.health.snapshot().map(row => row.model), [second]);
});

for (const start of [initial - 1, initial, initial + minute - 1]) {
  test(`后台额度：迟到查询起点 ${start - initial}ms 只申请新读数，不发题`, async t => {
    const reads = [];
    const f = await fixture(t, {forecast:row => reads.push(row.id)});
    f.fault('quota', model, initial + minute);
    f.advance(minute + 1);
    publishQuota(f, start);
    await f.tick();
    assert.equal(f.calls.length, 0);
    assert.equal(f.budget.status().lastDay, 0);
    assert.deepEqual(reads, ['alpha']);
    f.advance(1);
    publishQuota(f);
    await f.tick();
    assert.deepEqual(f.events, ['restored']);
  });
}

for (const change of ['reading', 'fault', 'peer', 'consent', 'disabled']) {
  test(`后台额度：等待授权期间 ${change} 变化不沿用旧许可`, { timeout:5000 }, async t => {
    const entered = Promise.withResolvers(), auth = Promise.withResolvers();
    const f = await fixture(t, {authorized() { entered.resolve(); return auth.promise; }});
    f.fault('quota');
    f.advance(2);
    publishQuota(f);
    const pending = f.tick();
    await entered.promise;
    try {
      if (change === 'reading') publishQuota(f);
      if (change === 'fault') {
        const real = f.health.beginTrial('alpha', model);
        assert.ok(real.beforeSend());
        assert.ok(real(null, true));
        f.fault('quota');
        f.advance(1);
        publishQuota(f);
      }
      if (change === 'peer') f.fault('rate', model, f.now(), 'beta');
      if (change === 'consent') f.budget.setEnabled(false);
      if (change === 'disabled') f.row.enabled = false;
    } finally { auth.resolve(true); }
    await pending;
    assert.equal(f.calls.length, 0);
    assert.equal(f.budget.status().lastDay, 0);
    assert.ok(f.health.snapshot().some(row => row.reason === 'quota' && !row.probing));
  });
}

test('后台额度答错：同一读数只用一次，刷新后独立退避不挡真实试行', async t => {
  const reads = [];
  const f = await fixture(t, {forecast:row => reads.push(row.id), reply(res, body) { answer(res, body.model, '4'); }});
  f.fault('quota');
  f.advance(1);
  publishQuota(f);
  await f.tick();
  f.advance(minute);
  await f.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.budget.status().lastDay, 1);
  assert.deepEqual(reads, ['alpha']);
  publishQuota(f);
  await f.tick();
  assert.equal(f.calls.length, 2);
  f.advance(minute);
  publishQuota(f);
  await f.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.budget.status().lastDay, 2);
  const [row] = healthStore(f.root).read();
  assert.equal(row.count, 1);
  assert.equal(row.until, initial);
  assert.equal('idleQuota' in f.health.readSnapshot().faults[0], false);
  const real = f.health.beginTrial('alpha', model);
  assert.ok(real.beforeSend());
  assert.ok(real(null, true));
});

test('后台额度试题在途收到新的耗尽读数，原成功不得清除故障', async t => {
  const f = await fixture(t, {reply(res, body) {
    f.advance(1);
    publishQuota(f, f.now(), true);
    answer(res, body.model);
  }});
  f.fault('quota');
  f.advance(1);
  publishQuota(f);
  await f.tick();
  assert.deepEqual(f.events, ['unconfirmed']);
  assert.deepEqual(f.health.snapshot().map(row => [row.reason, row.probing]), [['quota', false]]);
  assert.equal(f.budget.status().lastDay, 1);
});

for (const mode of ['truncated', 'revoked', 'rate', 'billing']) {
  test(`后台额度复测 ${mode}：不清原故障，不重发，不退还已发预算`, async t => {
    const f = await fixture(t, {reply(res, body) {
      if (mode === 'truncated') {
        res.writeHead(200, {'content-type':'application/json'});
        return res.end('{"status":"completed",');
      }
      if (mode === 'revoked') {
        f.budget.setEnabled(false);
        return answer(res, body.model);
      }
      res.writeHead(429, {'content-type':'application/json', 'retry-after':'700'});
      res.end(JSON.stringify({error:{code:mode === 'rate' ? 'rate_limit_exceeded' : 'insufficient_quota'}}));
    }});
    f.fault('quota');
    f.advance(1);
    publishQuota(f);
    await f.tick();
    assert.deepEqual(f.events, ['unconfirmed']);
    assert.ok(f.health.snapshot().some(row => row.reason === 'quota' && !row.probing));
    if (mode === 'rate') assert.equal(f.health.snapshot().find(row => row.reason === 'rate').until, f.now()+700_000);
    if (mode === 'billing') assert.ok(f.health.snapshot().some(row => row.shared && row.until === null));
    f.advance(minute);
    f.budget.setEnabled(true);
    if (mode === 'rate' || mode === 'billing') publishQuota(f);
    await f.tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.budget.status().lastDay, 1);
  });
}

test('后台额度：撤销后仍能无生成地重新核验官方额度', async t => {
  const reads = [];
  const f = await fixture(t, {forecast:row => reads.push(row.id)});
  f.budget.setEnabled(false);
  f.fault('quota');
  f.advance(1);
  await f.tick();
  assert.deepEqual(reads, ['alpha']);
  publishQuota(f);
  await f.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(f.budget.status().lastDay, 0);
});

test('后台额度：混合故障不能发题，但无读数时仍须触发官方复核', async t => {
  const reads = [];
  const f = await fixture(t, {forecast:row => reads.push(row.id)});
  f.fault('quota');
  f.fault('temporary', null);
  f.advance(1);
  await f.tick();
  assert.deepEqual(reads, ['alpha']);
  assert.equal(f.calls.length, 0);
  assert.equal(f.budget.status().lastDay, 0);
});

test('one idle check per round, exact model and answer, fair rotation and bounded retry', async t => {
  const f = await fixture(t, { reply(res, body, n) {
    answer(res, n === 1 ? second : body.model, n === 3 ? '4' : '5');
  } });
  f.fault('overload', model, initial + minute);
  f.fault('temporary', second, initial + minute);
  f.advance(minute - 1);
  await f.tick();
  assert.equal(f.calls.length, 0);
  f.advance(1);
  await f.tick();
  assert.equal(f.health.snapshot()[0].until, f.now() + 2 * minute);
  assert.deepEqual(f.calls.map(c => c.model), [model]);
  f.advance(minute);
  await f.tick();
  assert.deepEqual(f.health.snapshot().map(r => r.model), [model]);
  f.advance(minute);
  await f.tick();
  assert.equal(f.health.snapshot()[0].until, f.now() + 4 * minute);
  f.advance(4 * minute);
  await f.tick();
  assert.deepEqual(f.health.snapshot(), []);
  assert.deepEqual(f.events, ['unconfirmed', 'restored', 'unconfirmed', 'restored']);
  assert.equal(f.budget.status().lastDay, 4);
  assert.ok(f.calls.every(request => request.max_output_tokens === 64 && request.store === false));
});

test('a 429 from idle recovery stops all synthetic probes even after the stated delay', async t => {
  const f = await fixture(t, { reply(res) {
    res.writeHead(429, { 'retry-after': '777', 'content-type': 'application/json' });
    res.end('{"error":{"type":"rate_limit_exceeded"}}');
  } });
  f.fault('connection');
  await f.tick();
  const rate = f.health.snapshot().find(r => r.reason === 'rate');
  assert.equal(rate.until, initial + 777_000);
  assert.equal(rate.pending, undefined);
  f.advance(800_000);
  await f.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.budget.status().lastDay, 1);
  assert.equal(f.health.trialAccounts().has('alpha'), true);
});

test('no background spend on forbidden, unavailable, unlisted or non-text targets', async t => {
  const f = await fixture(t);
  f.fault('model');
  f.fault('quality', second);
  f.fault('overload', 'gpt-image-2.6');
  f.fault('temporary', 'unlisted-model');
  f.fault('overload', model);
  f.fault('temporary', second);
  await f.tick();
  f.fault('auth');
  f.fault('connection');
  await f.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(f.budget.status().lastDay, 0);
  assert.ok(f.health.snapshot().every(fault => !fault.probing));
  for (const options of [
    { available: false }, { headroom: 0 }, { authorized: () => false },
    { policy: { accounts: { alpha: 'observe' } } }, { policy: { tpm: 1 } },
    { config: { enabled: false } }, { config: 'not-json' },
    { config: { enabled: true, accounts: ['alpha'], models: [model], intervalMs: minute } },
  ]) {
    const denied = await fixture(t, options);
    denied.fault('connection');
    await denied.tick();
    assert.equal(denied.calls.length, 0);
    assert.equal(denied.budget.status().lastDay, 0);
    assert.equal(denied.health.snapshot()[0].until, initial);
  }
});

test('paused tags and spent tag allowances cannot be bypassed by idle checks', async t => {
  const f = await fixture(t);
  const { changeTags } = await import('../admin/tags.mjs');
  const rule = { priority: 'normal', limit: 1, enabled: false, color: 'blue' };
  const { tags } = changeTags(f.root, { action: 'tag-create', name: '隔离', rule }, Error);
  const tag = tags[0].id;
  changeTags(f.root, { action: 'tag-move', ids: ['alpha'], tag }, Error);
  f.fault('connection');
  await f.tick();
  assert.equal(f.budget.status().lastDay, 0);
  assert.equal(f.calls.length, 0);
  changeTags(f.root, { action: 'tag-rename', tag, name: '测试', rule: { ...rule, enabled: true } }, Error);
  await f.tick();
  assert.equal(f.calls.length, 1);
  f.fault('temporary');
  f.advance(minute);
  await f.tick();
  assert.equal(f.budget.status().lastDay, 1);
  assert.equal(f.calls.length, 1);
});

test('a manual probe, a new shared gate or revocation during authorization vetoes dispatch', { timeout: 7000 }, async t => {
  for (const reason of ['manual', 'rate', 'disabled', 'consent']) {
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const f = await fixture(t, { authorized() { entered.resolve(); return gate.promise; } });
    f.fault('overload');
    const running = f.tick();
    await entered.promise;
    if (reason === 'manual') {
      assert.ok(f.health.beginProbe('alpha', model)(null, true));
    } else if (reason === 'rate') {
      f.fault('rate', model, initial, 'beta');
    } else if (reason === 'disabled') {
      f.row.enabled = false;
    } else {
      f.budget.setEnabled(false);
    }
    gate.resolve(true);
    await running;
    assert.equal(f.calls.length, 0);
    assert.equal(f.budget.status().lastDay, 0);
  }
});

test('stopping a gateway aborts the network call and preserves its hold and reservation', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const f = await fixture(t, { reply(res) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{');
    entered.resolve();
  } });
  f.fault('connection');
  const running = f.tick();
  await entered.promise;
  assert.equal(f.health.beginProbe('alpha', model), null);
  assert.equal(f.health.beginTransientTrial('alpha', second, identity('alpha')), null);
  await f.close();
  await running;
  f.advance(5 * minute);
  await f.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.budget.status().lastDay, 1);
  const [held] = f.health.snapshot();
  assert.equal(held.probing, false);
  assert.equal(held.reason, 'connection');
});

test('legacy allow-list round is single-flight and stop cancels its only timer', async () => {
  const health = createHealth({ identity, now: () => initial });
  health.recordFailure('alpha', model, { reason: 'overload', until: initial });
  const gate = Promise.withResolvers();
  let sends = 0, cancelled = false;
  const service = startRecovery({
    config: { enabled: true, accounts: ['alpha'], models: [model], intervalMs: minute }, health,
    accounts: () => [{ id: 'alpha', enabled: true, port: 18999 }],
    schedule: () => 0, cancel: handle => { cancelled = handle === 0; },
    async probe() { sends++; return gate.promise; },
  });
  const first = service.runOnce();
  assert.equal(service.runOnce(), first);
  gate.resolve({ success: true, status: 200, model, answer: '5' });
  await first;
  assert.deepEqual(health.snapshot(), []);
  await service.stop();
  await service.runOnce();
  assert.equal(sends, 1);
  assert.ok(cancelled);
});
