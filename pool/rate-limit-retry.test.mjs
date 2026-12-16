import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHealth } from './health.mjs';
import { gateway } from './gateway.mjs';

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
  const health = createHealth({ identity });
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
  const send = (options = {}) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer pool', ...options.headers },
    body: requestBody,
    signal: options.signal ?? AbortSignal.timeout(4000),
  });
  const faults = () => health.snapshot().filter(fault => fault.id === 'alpha');
  return { calls, faults, records, results, send };
}

const limited = (headers) => (res => {
  res.writeHead(429, { 'content-type': 'application/json', ...headers });
  res.end('{"error":{"type":"rate_limit_exceeded","message":"slow down"}}');
});
const ok = (res => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(completed);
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
