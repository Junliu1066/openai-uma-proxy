import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHealth } from './health.mjs';
import { clientKey, gateway } from './gateway.mjs';
import { quotaAvailability } from './quota-availability.mjs';
import { rawQuotaPercent } from './quota-cycles.mjs';

const keyA = 'a'.repeat(64);
const keyB = 'b'.repeat(64);
const ownerA = '1'.repeat(64);
const ownerB = '2'.repeat(64);
const betaId = `2${'b'.repeat(63)}`;
const model = 'fixture';
const requestBody = JSON.stringify({ model, stream: true });
// A trial only clears the pause on a terminal event carrying an id and usable output.
const completed = 'event: response.completed\ndata: ' + JSON.stringify({
  type: 'response.completed',
  response: {
    id: 'resp_fixture', status: 'completed',
    output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 3, output_tokens: 2 },
  },
}) + '\n\n';

async function backend(handler) {
  for (let port = 18730; port < 18750; port++) {
    const server = createServer(handler);
    server.listen(port, '127.0.0.1');
    try { await once(server, 'listening'); return server; }
    catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw new Error('fixture ports are occupied');
}

async function fixture(t, options = {}) {
  const { reply, ...gatewayOptions } = options;
  const calls = [], results = [], records = [];
  const handler = id => async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ id, body: Buffer.concat(chunks).toString() });
    return reply(res, id, calls.length);
  };
  const alpha = await backend(handler('alpha'));
  const beta = await backend(handler(betaId));
  const rows = [{ id: 'alpha', port: alpha.address().port, enabled: true },
    { id: betaId, port: beta.address().port, enabled: true }];
  const root = mkdtempSync(join(tmpdir(), 'uma-rate-limit-'));
  const identity = id => id === 'alpha' ? ownerA : ownerB;
  // The health store stays in memory so the assertions do not depend on a state dir.
  const health = createHealth({ identity, now: gatewayOptions.now });
  const proxy = gateway({ root, accounts: () => rows, backendKey: id => id === 'alpha' ? keyA : keyB,
    identity, health, poolAuthorize: key => key === 'pool',
    allowFailover: () => false, observeUsage: true,
    onResult: row => results.push(row), onRequest: row => records.push(row),
    ...gatewayOptions });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    return Promise.all([proxy, alpha, beta].map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  });
  const url = `http://127.0.0.1:${proxy.address().port}/v1/responses`;
  const send = (options = {}) => fetch(options.chat ? url.replace('/responses', '/chat/completions') : url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer pool', ...options.headers },
    body: options.body ?? requestBody,
    signal: options.signal ?? AbortSignal.timeout(4000),
  });
  const faults = () => health.snapshot().filter(fault => fault.id === 'alpha');
  return { calls, faults, records, results, send, quota: quotaAvailability(root) };
}

const limited = (headers) => (res => {
  res.writeHead(429, { 'content-type': 'application/json', ...headers });
  res.end('{"error":{"type":"rate_limit_exceeded","message":"slow down"}}');
});
const ok = (res => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(completed);
});

const clockStart = Date.parse('2026-12-09T09:48:54Z');
const quotaBody = JSON.stringify({ error: { type: 'usage_limit_reached', resets_in_seconds: 6880 } });
const chat = { chat: true, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'fixture' }] }) };
const fixedHeaders = { authorization: `Bearer ${clientKey('alpha', keyA)}` };

for (const [label, headers] of [['body only', {}], ['body later than header', { 'retry-after': '5' }], ['header later than body', { 'retry-after': '7000' }]]) {
  test(`Chat quota rejection preserves the body and the longest reset: ${label}`, async t => {
    const f = await fixture(t, { now: () => clockStart, reply(res) {
      res.writeHead(429, { 'content-type': 'application/json', ...headers }).end(quotaBody);
    } });
    const response = await f.send(chat);
    assert.equal(response.status, 429);
    assert.equal(await response.text(), quotaBody);
    assert.equal(response.headers.get('retry-after'), String(Math.max(6880, Number(headers['retry-after']) || 0)));
    assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
  });
}

const futureReset = new Date(clockStart + 6880000);
for (const [label, resetAt, seconds] of [
  ['GMT', futureReset.toUTCString(), '6880'],
  ['unspecified timezone', futureReset.toISOString().slice(0, -1), null],
]) {
  test(`fixed Chat handles an absolute quota reset: ${label}`, async t => {
    const body = JSON.stringify({ error: { type: 'usage_limit_reached', reset_at: resetAt } });
    const f = await fixture(t, { now: () => clockStart, reply(res) {
      res.writeHead(429, { 'content-type': 'application/json' }).end(body);
    } });
    for (let i = 0; i < 2; i++) {
      const response = await f.send({ ...chat, headers: fixedHeaders });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get('retry-after'), seconds);
      if (!i) assert.equal(await response.text(), body);
      else await response.text();
    }
    assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
  });
}

test('a millisecond-only quota hint reaches fixed Chat clients as whole seconds', async t => {
  const body = '{"error":{"type":"insufficient_quota"}}';
  const f = await fixture(t, { now: () => clockStart, reply(res) {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after-ms': '12501' }).end(body);
  } });
  const response = await f.send({ ...chat, headers: fixedHeaders });
  assert.equal(response.status, 429);
  assert.equal(await response.text(), body);
  assert.equal(response.headers.get('retry-after'), '13');
  assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
});

const windowAt = (usedPercent, time) => ({ usedPercent, resetAt: new Date(time).toISOString() });
function recordQuota(f, id, owner, at, primary, secondary) {
  f.quota.record(id, owner, { primary, secondary, limitReached: primary.usedPercent === 100 || secondary.usedPercent === 100 }, at, at);
}

test('fixed account stays blocked after its latest exhausted window until an official refresh', async t => {
  let clock = clockStart;
  const f = await fixture(t, { persistBindings: true, now: () => clock, reply: ok });
  recordQuota(f, 'alpha', ownerA, clock, windowAt(100, clock + 60001), windowAt(100, clock + 3600100));
  let response = await f.send({ ...chat, headers: fixedHeaders });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '3601');
  await response.text();
  clock += 3700000;
  response = await f.send({ ...chat, headers: fixedHeaders });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), null);
  await response.text();
  assert.deepEqual(f.calls, []);
  recordQuota(f, 'alpha', ownerA, clock, windowAt(1, clock + 18000000), windowAt(20, clock + 604800000));
  response = await f.send({ headers: fixedHeaders });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), completed);
  assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
});

test('two full pool accounts report the first known opportunity without dispatching', async t => {
  const f = await fixture(t, { persistBindings: true, now: () => clockStart, reply: ok });
  recordQuota(f, 'alpha', ownerA, clockStart, windowAt(100, clockStart + 60000), windowAt(100, clockStart + 90000));
  recordQuota(f, betaId, ownerB, clockStart, windowAt(100, clockStart + 120000), windowAt(0, clockStart + 604800000));
  const response = await f.send(chat);
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, 'quota_exhausted');
  assert.equal(response.headers.get('retry-after'), '90');
  assert.deepEqual(f.calls, []);
});

test('limitReached without a full window does not advertise an unrelated reset', async t => {
  const f = await fixture(t, { persistBindings: true, now: () => clockStart, reply: ok });
  f.quota.record('alpha', ownerA, { limitReached: true, primary: windowAt(98, clockStart + 18000000) }, clockStart, clockStart);
  const response = await f.send({ ...chat, headers: fixedHeaders });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), null);
  await response.text();
  assert.deepEqual(f.calls, []);
});

for (const [label, first, second] of [
  ['rounded display', { ...windowAt(100, clockStart + 60000), [rawQuotaPercent]: 99.9 }, undefined],
  ['unknown reset in one full window', windowAt(100, clockStart + 60000), { usedPercent: 100 }],
]) {
  test(`a held account with ${label} cannot promise a retry deadline`, async t => {
    const f = await fixture(t, { persistBindings: true, now: () => clockStart, reply: ok });
    f.quota.record('alpha', ownerA, { limitReached: true, primary: first, secondary: second }, clockStart, clockStart);
    const response = await f.send({ ...chat, headers: fixedHeaders });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), null);
    await response.text();
    assert.deepEqual(f.calls, []);
  });
}

test('a later partial reading must not shorten a previously full second window', async t => {
  let clock = clockStart;
  const f = await fixture(t, { persistBindings: true, now: () => clock, reply: ok });
  recordQuota(f, 'alpha', ownerA, clock, windowAt(100, clock + 60000), windowAt(100, clock + 3600000));
  clock += 1000;
  recordQuota(f, 'alpha', ownerA, clock, windowAt(100, clock + 59000), { usedPercent: null });
  const response = await f.send({ ...chat, headers: fixedHeaders });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), null);
  await response.text();
  assert.deepEqual(f.calls, []);
});

test('a bound Responses continuation gets its own exhausted window, not the healthy peer or a foreign identity', async t => {
  const f = await fixture(t, { persistBindings: true, now: () => clockStart, reply: ok });
  const parent = await f.send();
  assert.equal(parent.status, 200);
  assert.equal(await parent.text(), completed);
  recordQuota(f, 'alpha', ownerA, clockStart, windowAt(100, clockStart + 6880000), windowAt(47, clockStart + 604800000));
  recordQuota(f, 'alpha', ownerB, clockStart, windowAt(100, clockStart + 10000), windowAt(0, clockStart + 604800000));
  const response = await f.send({ body: JSON.stringify({ model, input: 'next', previous_response_id: 'resp_fixture' }) });
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, 'quota_exhausted');
  assert.equal(response.headers.get('retry-after'), '6880');
  assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
});

test('a short rate limit waits once and finishes on the same account', async t => {
  let attempt = 0;
  const f = await fixture(t, {
    rateRetryMaxWaitMs: 5000, rateRetryMarginMs: 20,
    reply(res) { return ++attempt === 1 ? limited({ 'retry-after': '1' })(res) : ok(res); },
  });
  const started = Date.now();
  const response = await f.send();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), completed);
  assert.ok(Date.now() - started >= 900, 'the retry must respect the stated window');
  // One extra attempt on the original account: no rotation, no replay storm.
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'alpha']);
  assert.deepEqual(f.results.map(row => [row.id, row.status, row.retried]),
    [['alpha', 429, true], ['alpha', 200, undefined]]);
  // A single call counts once, but it is marked as retried for the operator.
  assert.deepEqual(f.records.map(row => [row.success, row.retried, row.errorType]), [[true, true, null]]);
  // The completed trial lifts the pause instead of leaving the account stuck.
  assert.deepEqual(f.faults(), []);
});

test('a bare 429 without Retry-After still hands back a wait window', async t => {
  const f = await fixture(t, { rateRetryMaxWaitMs: 1000, reply: limited({}) });
  const response = await f.send();
  assert.equal(response.status, 429);
  // The gateway's own doubled pause is published, so the client is never left blind.
  assert.ok(Number(response.headers.get('retry-after')) > 0, 'a wait window must be advertised');
  await response.text();
  assert.deepEqual(f.calls.map(call => call.id), ['alpha']);
  assert.deepEqual(f.faults().map(fault => fault.reason), ['rate']);
});

test('a long rate limit keeps the task on its account and never rotates', async t => {
  const f = await fixture(t, { rateRetryMaxWaitMs: 5000, reply: limited({ 'retry-after': '3600' }) });
  const first = await f.send({ headers: { 'session-id': 'fixture-thread' } });
  assert.equal(first.status, 429);
  assert.equal(first.headers.get('retry-after'), '3600');
  await first.text();
  assert.match(f.records.at(-1).task, /^[a-f0-9]{12}$/);
  // A follow-up in the same task waits for its own account instead of moving to the peer.
  const again = await f.send({ headers: { 'session-id': 'fixture-thread' } });
  assert.equal(again.status, 429);
  assert.equal(again.headers.get('retry-after'), '3600');
  await again.text();
  assert.deepEqual(f.calls.map(call => call.id), ['alpha']);
});

test('a repeated short limit stops after one retry instead of looping', async t => {
  const f = await fixture(t, { rateRetryMaxWaitMs: 5000, rateRetryMarginMs: 20,
    reply: limited({ 'retry-after': '1' }) });
  const response = await f.send();
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('retry-after')) > 0);
  await response.text();
  // At most one extra attempt per call; the second failure is handed back to the client.
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'alpha']);
  assert.deepEqual(f.records.map(row => [row.success, row.retried, row.errorType]),
    [[false, true, 'http_429']]);
});

test('an interrupted wait never sends a second generation', async t => {
  const f = await fixture(t, { rateRetryMaxWaitMs: 5000, rateRetryMarginMs: 20,
    reply: limited({ 'retry-after': '1' }) });
  await assert.rejects(f.send({ signal: AbortSignal.timeout(120) }));
  await new Promise(resolve => setTimeout(resolve, 1400));
  assert.deepEqual(f.calls.map(call => call.id), ['alpha']);
  // The abandoned wait is recorded as an interruption, never as a second attempt.
  assert.deepEqual(f.records.map(row => [row.success, row.errorType]), [[false, 'client_aborted']]);
});
