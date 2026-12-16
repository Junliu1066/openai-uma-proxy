import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQualityMonitor, createQualityProbe } from './quality.mjs';
import { createHealth } from './health.mjs';

const pair = { target: 'candidate', control: 'reference', model: 'model-a' };
const config = { enabled: true, authorized: true, intervalMs: 60_000, maxRequestsPerRun: 2, pairs: [pair] };
const replies = ['43', '8', '6', '63'];
const ok = (model, answer) => ({ success: true, status: 200, model, answer });
function fixture(overrides = {}) {
  const calls = [], isolated = [];
  let turn = 0;
  const { respond, ...options } = overrides;
  const monitor = createQualityMonitor({ config, eligible: () => true,
    probe(args) {
      calls.push(args);
      if (respond) return respond(args);
      return ok(args.model, args.id === pair.control ? replies[turn++ % 4] : '1');
    }, quarantine: (...key) => isolated.push(key), ...options });
  return { monitor, calls, isolated };
}

test('默认关闭；未授权、缺预算和伪对照都不安排定时器或探测', async () => {
  for (const invalid of [undefined, { ...config, authorized: 'true' }, { ...config, enabled: false },
    { ...config, maxRequestsPerRun: 1 }, { ...config, threshold: 1 }, { ...config, intervalMs: 0 },
    { ...config, pairs: [{ ...pair, control: pair.target }] }, { ...config, pairs: [] }]) {
    let timers = 0;
    const { calls, monitor } = fixture({ config: invalid, schedule: () => ++timers });
    monitor.start(); await monitor.runOnce(); await monitor.stop();
    assert.equal(timers, 0); assert.equal(calls.length, 0);
  }
});

test('三道不同题逐一用单独同模型对照，只隔离目标的该模型', async () => {
  const { monitor, isolated, calls } = fixture();
  await monitor.runOnce(); await monitor.runOnce(); assert.deepEqual(isolated, []);
  await monitor.runOnce(); assert.deepEqual(isolated, [[pair.target, pair.model]]);
  assert.deepEqual(calls.map(c => c.id), Array.from({ length: 3 }, () => [pair.control, pair.target]).flat());
  assert.equal(new Set(calls.map(c => c.input)).size, 3);
  for (let i = 0; i < calls.length; i += 2) {
    assert.equal(calls[i].input, calls[i+1].input); assert.equal(calls[i].model, calls[i+1].model);
  }
});

for (const [why, onControl, response] of [
  ['目标429', false, () => ({ success: false, status: 429 })],
  ['目标超时', false, () => { throw new Error('timeout'); }],
  ['对照无结果', true, () => null], ['对照答错', true, () => ok(pair.model, '90')],
  ['对照模型不匹配', true, () => ok('different', '8')],
  ['目标模型不匹配', false, () => ok('different', '90')],
  ['目标答对', false, () => ok(pair.model, '8')], ['答案不明确', false, () => ok(pair.model, 'I cannot answer.')],
]) test(`${why}打断连续错误，不充当隔离证据`, async () => {
  let round = 0;
  const { monitor, isolated } = fixture({ respond: ({ id, model }) => {
    if (round === 1 && (id === pair.control) === onControl) return response();
    return ok(model, id === pair.control ? replies[round % 4] : '0');
  } });
  for (; round < 4; round++) await monitor.runOnce();
  assert.deepEqual(isolated, []);
  await monitor.runOnce(); assert.deepEqual(isolated, [[pair.target, pair.model]]);
});

test('两次预算只允许一组；按模型轮转而非跨模型合并证据', async () => {
  const { monitor, isolated, calls } = fixture({ config: { ...config, threshold: 2,
    pairs: [pair, { ...pair, model: 'model-b' }] }, respond: ({ id, model, input }) =>
    ok(model, id === pair.control ? (input.includes('17 plus') ? '43' : '8') : '0') });
  await monitor.runOnce(); await monitor.runOnce(); assert.deepEqual(isolated, []);
  assert.deepEqual(calls.map(c => c.model), ['model-a','model-a','model-b','model-b']);
  await monitor.runOnce(); assert.deepEqual(isolated, [[pair.target, 'model-a']]);
});

test('对照期间手工停用，不再发送目标请求或改变手工状态', async () => {
  let enabled = true;
  const { monitor, calls, isolated } = fixture({ eligible: () => enabled, respond: ({ model }) => {
    enabled = false; return ok(model, '43');
  } });
  await monitor.runOnce(); await monitor.runOnce();
  assert.deepEqual(calls.map(c => c.id), [pair.control]); assert.deepEqual(isolated, []); assert.equal(enabled, false);
});

test('停止取消进行中的对照，定时器不重叠也不再续排', async () => {
  let callback, scheduled = 0, cancelCount = 0, entered;
  const active = new Promise(resolve => { entered = resolve; });
  const { monitor, calls } = fixture({ schedule: cb => { callback = cb; return ++scheduled; }, cancel: () => { cancelCount++; },
    respond: ({ signal }) => new Promise(resolve => { entered(); signal.addEventListener('abort', () => resolve(null), { once: true }); }),
  });
  monitor.start(); monitor.start(); assert.equal(scheduled, 1); assert.equal(calls.length, 0);
  const first = callback(); await active;
  const concurrent = monitor.runOnce(); await monitor.stop(); await Promise.all([first, concurrent]);
  assert.equal(calls.length, 1); assert.equal(scheduled, 1); assert.equal(cancelCount, 1);
});

const input = { id: pair.target, model: pair.model, input: 'Reply with OK.' };
const row = { id: input.id, port: 18410, enabled: true };
function transport(overrides) {
  return createQualityProbe({ accounts: () => [row], backendKey: () => 'synthetic', now: () => 1000, ...overrides });
}
test('共享预留仅扣一次，发送相同请求体，收到429保留冷却并归还并发槽', async () => {
  let used = 0, released = 0, body;
  const probe = transport({ reserveProbe: request => {
    body = request.body; used++; assert.equal(request.id, input.id); assert.equal(request.model, input.model);
    return () => released++;
  }, fetchImpl: async (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:18410/v1/responses'); assert.equal(opts.body, body); assert.equal(opts.redirect, 'error');
    return new Response('rate limited', { status: 429, headers: { 'retry-after': '20' } });
  } });
  const r = await probe(input); assert.equal(r.status, 429); assert.equal(r.success, false);
  assert.equal(r.failure.reason, 'rate'); assert.equal(r.failure.until, 21000);
  assert.deepEqual([used, released], [1,1]);
});
test('429 probe blocks before body and replaces provisional rate with final quota', async () => {
  const health = createHealth({ now: () => 1000 });
  let allowBody, reading;
  const bodyStarted = new Promise(resolve => { reading = resolve; });
  const probe = transport({ reserveProbe: () => () => {},
    beginLimit: health.beginLimit, onLimit: health.recordFailure, capture: health.capture,
    fetchImpl: async () => ({ status: 429, headers: new Headers(), body: (async function* () {
      await new Promise(resolve => { allowBody = resolve; reading(); });
      yield Buffer.from('{"error":{"code":"usage_limit_reached","retry_after":2}}');
    })() }),
  });
  const result = probe(input);
  await bodyStarted;
  try { assert.deepEqual(health.snapshot().map(f => [f.reason, f.until]), [['rate', 61_000]]); }
  finally { allowBody(); }
  assert.equal((await result).recordedFailure, true);
  assert.deepEqual(health.snapshot().map(f => [f.reason, f.until]), [['quota', 3000]]);
});
test('手工禁用不预留；预算拒绝绝不发送', async () => {
  for (const enabled of [true, false]) {
    let used = 0, sends = 0;
    const probe = transport({ accounts: () => [{ ...row, enabled }], reserveProbe: () => { used++; return null; },
      fetchImpl: () => { sends++; throw Error(); } });
    assert.equal((await probe(input)).success, false); assert.equal(sends, 0); assert.equal(used, Number(enabled));
  }
});
test('仅完整同模型 assistant output_text 才能返回答案', async () => {
  const good = { status: 'completed', model: input.model, output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: ' OK ' }] }] };
  for (const candidate of [good, { ...good, status: 'incomplete' }, { ...good, model: 'wrong' }, { ...good, output: [] }]) {
    let released = 0;
    const probe = transport({ reserveProbe: () => () => released++, fetchImpl: async () => Response.json(candidate) });
    const result = await probe(input); assert.equal(result.success, candidate === good); assert.equal(released, 1);
    assert.equal(result.answer, candidate === good ? 'OK' : undefined);
  }
});
