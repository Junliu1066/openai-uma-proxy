import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { healthStore } from './health-store.mjs';
import { createHealth, failureOf, validateHealthRows } from './health.mjs';

const id = 'alpha', model = 'fixture-model', owner = 'a'.repeat(64);
const manual = { requireModelFault: true, missing: true };
const missing = { error: { code: 'model_not_found', type: 'invalid_request_error' } };
const minute = 60_000;

function fixture({ root, status = 404, payload = missing, headers = {} } = {}) {
  let time = 1000, identity = owner, credential = 'first';
  const now = () => time;
  const fresh = () => createHealth({ root, now, identity: () => identity, credential: () => credential });
  const health = fresh();
  health.acquire(id, model, true)(failureOf(status, payload, headers, time), false);
  return { health, now, fresh, advance: ms => { time += ms; }, begin: () => health.beginProbe(id, model, manual),
    rotate: () => { credential = 'second'; }, identify: value => { identity = value; } };
}

function persistent(t) {
  const root = mkdtempSync(join(tmpdir(), 'model-hold-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { ...fixture({ root }), store: healthStore(root) };
}

test('一次明确缺模后仍隔离业务和自动探测，冷却后可人工确认恢复', () => {
  const { health, advance, begin } = fixture();
  advance(minute - 1);
  assert.deepEqual(health.unavailable([id], model), { wait: null, message: '当前没有可用账号。上次请求未找到模型' });
  assert.equal(begin(), null);
  advance(1);
  assert.equal(health.acquire(id, model, true), null);
  assert.equal(health.beginProbe(id, model), null);
  assert.equal(health.beginProbe(id, model, { requireModelFault: true }), null);
  assert.equal(health.beginProbe(id, model, { missing: true }), null);
  const finish = begin();
  assert.equal(typeof finish, 'function');
  assert.equal(finish.beforeSend(), true);
  assert.equal(finish.beforeSend(), false);
  assert.equal(finish(null, true), true);
  assert.equal(health.allowed(id, model), true);
  assert.equal(begin(), null);
});

test('400/404 只认顶层明确错误，快照与持久化仅含脱敏信息', t => {
  const message = 'The model private-input does not exist or you do not have access to it.';
  const payload = { error: { ...missing.error, message } };
  for (const status of [400, 404]) {
    const failure = failureOf(status, payload);
    assert.deepEqual(failure, { reason: 'model', detail: 'model_not_found', replay: false, until: null });
  }
  const { health, store, fresh } = persistent(t);
  health.recordFailure(id, model, failureOf(400, payload));
  const rows = store.read();
  assert.equal(rows[0].detail, 'model_not_found');
  assert.ok(!JSON.stringify(rows).includes('private-input'));
  const [fault] = fresh().snapshot();
  assert.deepEqual(fault, { id, model, reason: 'model', message: '上次请求未找到模型', recoverable: true,
    since: 1000, until: 1000 + 2 * minute, probing: false, alternate: null, outcome: null });
});

test('拒绝、冲突、类型猜测、非目标状态均不授予缺模复测或重放', () => {
  for (const [status, payload] of [
    [403, missing], [200, missing], [503, missing], [404, missing.error], [404, { response: missing }],
    [404, { ...missing, response: { error: { code: 'model_access_denied' } } }],
    [404, { ...missing, response: { error: { code: 'unknown' } } }],
    [404, { ...missing, code: 'permission_denied' }],
    [404, { error: { type: 'model_not_found' } }],
    ...['model_not_supported', 'unsupported_model', 'model_access_denied'].map(code => [400, { error: { code } }]),
    ...['unknown', 'model_access_denied', 'permission_denied', 'server_is_overloaded']
      .map(type => [400, { error: { code: 'model_not_found', type } }]),
    ...['no auth available', 'Access denied', 'Permission denied', 'You do not have access to this model', '无权限',
      'You have no access to this model.', '该账号无权使用此模型。', 'Access to this model is denied.',
      'Your account is not permitted to use this model.', 'Your organization is not allowed to use this model.',
      '该模型未授权', 'Insufficient permissions for model.']
      .map(message => [404, { error: { ...missing.error, message } }]),
  ]) {
    const failure = failureOf(status, payload);
    assert.deepEqual(failure, { reason: 'model', detail: 'model_denied', replay: false, until: null });
    const { health, advance, begin } = fixture({ status, payload });
    advance(100 * minute);
    assert.equal(health.snapshot()[0].recoverable, undefined);
    assert.equal(health.snapshot()[0].until, null);
    assert.equal(begin(), null);
  }
  assert.equal(failureOf(404, { error: { message: 'model_not_found' } }), null);
  assert.equal(failureOf(401, missing).reason, 'auth');
  assert.equal(failureOf(429, missing).reason, 'rate');
});

test('硬拒绝与未分类旧记录不会被迟到的缺模降级', t => {
  const { health, store, begin, advance } = persistent(t);
  health.recordFailure(id, model, failureOf(403, missing));
  assert.equal(store.read()[0].detail, 'model_denied');
  for (const legacy of [false, true]) {
    if (legacy) store.change(rows => { delete rows[0].detail; return rows; });
    assert.equal(begin(), null);
    health.recordFailure(id, model, failureOf(404, missing));
    advance(60 * minute);
    assert.equal(store.read()[0].detail, 'model_denied');
    assert.equal(health.snapshot()[0].until, null);
    assert.equal(begin(), null);
  }
});

test('存量无标记模型记录仍有效，伪造标记、缺少身份或模型、非法冷却拒绝载入', t => {
  const { store } = persistent(t);
  const [row] = store.read();
  const old = { ...row, until: null };
  delete old.detail;
  assert.deepEqual(validateHealthRows([old]), [old]);
  const temporary = { ...row, reason: 'temporary', detail: 'h2_protocol' };
  assert.deepEqual(validateHealthRows([temporary]), [temporary]);
  for (const invalid of [{ owner: undefined }, { model: null }, { reason: 'temporary' },
    { detail: 'other' }, { until: null }, { until: row.since + minute - 1 }]) {
    assert.throws(() => validateHealthRows([{ ...row, ...invalid }]), /invalid health row/);
  }
});

test('至少冷却一分钟，较晚的 Retry-After 和之前的更长截止时间不被缩短', () => {
  for (const seconds of [1, 180]) {
    const { health, now, advance, begin } = fixture({ status: 400, headers: { 'retry-after': String(seconds) } });
    const wait = Math.max(minute, seconds * 1000);
    assert.equal(health.snapshot()[0].until, now() + wait);
    if (seconds === 180) health.recordFailure(id, model, failureOf(404, missing));
    advance(wait - 1);
    assert.equal(begin(), null);
    advance(1);
    assert.equal(typeof begin(), 'function');
  }
});

test('目录成功、未派发、错答或再次缺模均不会解除隔离，允许之后再人工复测', () => {
  const { health, now, advance, begin } = fixture();
  advance(minute);
  const unsent = begin();
  assert.equal(unsent.current(), true);
  assert.equal(unsent.current(), true);
  assert.equal(unsent(null, true), false);
  assert.equal(unsent.beforeSend(), false);
  for (const failure of [null, failureOf(404, missing)]) {
    const finish = begin();
    assert.equal(finish.beforeSend(), true);
    assert.equal(finish(failure, false), false);
    assert.equal(health.allowed(id, model), false);
    assert.equal(health.snapshot()[0].recoverable, true);
  }
  assert.equal(begin(), null);
  advance(health.snapshot()[0].until - now());
  const next = begin();
  assert.ok(next.beforeSend());
  assert.ok(next(null, true));
});

test('复测临时失败后仅到期的同身份、同模型过载或临时故障及账号连接故障可随缺模一并确认', () => {
  const { health, now, advance, begin } = fixture();
  advance(minute);
  const first = begin();
  assert.ok(first.beforeSend());
  assert.equal(first({ reason: 'overload', until: now() + 1 }, false), false);
  health.recordFailure(id, model, { reason: 'temporary', until: now() + 2 });
  health.recordFailure(id, model, { reason: 'connection', until: now() + 3 });
  health.recordFailure(id, 'other', { reason: 'temporary', until: now() });
  health.recordFailure('beta', model, { reason: 'quality' });
  advance(2);
  assert.equal(begin(), null);
  advance(1);
  assert.equal(health.beginProbe(id, model), null);
  assert.equal(health.beginProbe(id, 'other', manual), null);
  const finish = begin();
  assert.equal(health.snapshot().filter(f => f.probing).length, 4);
  assert.ok(finish.beforeSend());
  assert.ok(finish(null, true));
  assert.deepEqual(health.snapshot().map(f => [f.id, f.model, f.reason]),
    [[id, 'other', 'temporary'], ['beta', model, 'quality']]);
});

test('身份缺失或作用域不明的伴随记录必须挡住缺模复测', t => {
  const { health, store, advance, begin } = persistent(t);
  health.recordFailure(id, model, { reason: 'temporary', until: 1000 });
  advance(minute);
  const rows = store.read();
  for (const fields of [{ owner: undefined }, { model: null }, { reason: 'connection' }]) {
    store.change(() => [rows[0], { ...rows[1], ...fields }]);
    assert.equal(begin(), null);
    assert.equal(health.snapshot().length, 2);
  }
});

test('即使授权凭据已轮换或限额到期，也不能用缺模复测跳过授权、限流、额度或质量核查', () => {
  for (const [account, reason] of [[id, 'auth'], [id, 'quality'], [id, 'rate'], [id, 'quota'], ['beta', 'rate'], ['beta', 'quota']]) {
    const { health, now, advance, begin, rotate } = fixture();
    health.recordFailure(account, model, { reason, until: now() });
    rotate(); advance(minute);
    assert.equal(begin(), null);
    assert.equal(health.allowed(id, model), false);
    assert.deepEqual(health.snapshot().map(f => f.reason), ['model', reason]);
  }
});

test('领取、派发及确认均核对当前身份，不接受换号、模型不符或身份丢失', () => {
  for (const changed of [null, 'b'.repeat(64)]) {
    for (const sent of [false, true]) {
      const { health, advance, begin, identify } = fixture();
      advance(minute);
      assert.equal(health.beginProbe('beta', model, manual), null);
      assert.equal(health.beginProbe(id, 'other', manual), null);
      const finish = begin();
      if (sent) assert.ok(finish.beforeSend());
      identify(changed);
      assert.equal(begin(), null);
      assert.equal(health.snapshot().some(f => f.recoverable), false);
      assert.equal(finish.current(), false);
      if (!sent) assert.equal(finish.beforeSend(), false);
      assert.equal(finish(null, true), false);
      identify(owner);
      assert.equal(health.allowed(id, model), false);
    }
  }
});

test('跨实例只持有一份租约，过期旧结果不能清除新租约', t => {
  const { health, advance, begin, fresh } = persistent(t);
  const second = fresh();
  advance(minute);
  const first = begin();
  assert.ok(first.beforeSend());
  assert.equal(second.beginProbe(id, model, manual), null);
  advance(minute);
  assert.equal(first.current(), false);
  const replacement = second.beginProbe(id, model, manual);
  assert.equal(first(null, true), false);
  assert.equal(health.snapshot()[0].probing, true);
  assert.ok(replacement.beforeSend());
  assert.ok(replacement(null, true));
  assert.deepEqual(health.snapshot(), []);
});

test('派发与结算均拒绝过期租约、更新版本、质量隔离和后来出现的全域限制', () => {
  const changes = [
    ({ advance }) => advance(minute),
    ({ health }) => health.recordFailure(id, model, failureOf(404, missing)),
    ({ health }) => health.recordFailure(id, model, failureOf(403, missing)),
    ({ health }) => health.quarantine(id, model),
    ({ health, now }) => health.recordFailure('beta', model, { reason: 'rate', until: now() }),
    ({ health, now }) => health.recordFailure(id, model, { reason: 'temporary', until: now() }),
  ];
  for (const change of changes) for (const sent of [false, true]) {
    const state = fixture();
    state.advance(minute);
    const finish = state.begin();
    if (sent) assert.ok(finish.beforeSend());
    change(state);
    assert.equal(finish.current(), false);
    if (!sent) assert.equal(finish.beforeSend(), false);
    assert.equal(finish(null, true), false);
    assert.equal(state.health.allowed(id, model), false);
  }
});
