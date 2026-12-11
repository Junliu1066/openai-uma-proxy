import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHealth, failureOf } from './health.mjs';
import { gateway } from './gateway.mjs';

const keyA = 'a'.repeat(64);
const keyB = 'b'.repeat(64);
const ownerA = '1'.repeat(64);
const ownerB = '2'.repeat(64);
const betaId = `2${'b'.repeat(63)}`;
const model = 'fixture';
// A hosted tool makes the route ineligible for a 5xx retry unless the exit
// itself failed, which is exactly the branch this fixture pins down.
const requestBody = JSON.stringify({ model, stream: true, tools: [{ type: 'computer_use_preview' }] });
const completed = 'event: response.completed\ndata: ' + JSON.stringify({
  type: 'response.completed',
  response: {
    id: 'resp_fixture', status: 'completed',
    output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 3, output_tokens: 2 },
  },
}) + '\n\n';
// Verbatim shape returned by the per-account relay when its exit cannot finish
// the TLS handshake with chatgpt.com: flat body, no error envelope.
const relayBody = JSON.stringify({
  message: 'Post "https://chatgpt.com/backend-api/codex/responses/": utls: TLS handshake: EOF',
  type: 'server_error', code: 'internal_server_error',
});

const ok = res => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(completed);
};
const relayDown = res => {
  res.writeHead(500, { 'content-type': 'application/json' });
  res.end(relayBody);
};
const plainFailure = res => {
  res.writeHead(500, { 'content-type': 'application/json' });
  res.end('{"error":{"type":"server_error","message":"internal error"}}');
};

async function backend(handler) {
  for (let port = 18800; port < 18820; port++) {
    const server = createServer(handler);
    server.listen(port, '127.0.0.1');
    try { await once(server, 'listening'); return server; }
    catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw new Error('fixture ports are occupied');
}

async function fixture(t, { reply }) {
  const calls = [], results = [], records = [];
  const handler = id => async (req, res) => {
    for await (const chunk of req);
    calls.push(id);
    return reply(res, id);
  };
  const alpha = await backend(handler('alpha'));
  const beta = await backend(handler(betaId));
  const rows = [{ id: 'alpha', port: alpha.address().port, enabled: true },
    { id: betaId, port: beta.address().port, enabled: true }];
  const root = mkdtempSync(join(tmpdir(), 'uma-transport-'));
  const identity = id => id === 'alpha' ? ownerA : ownerB;
  const health = createHealth({ identity });
  const proxy = gateway({ root, accounts: () => rows, backendKey: id => id === 'alpha' ? keyA : keyB,
    identity, health, poolAuthorize: key => key === 'pool',
    allowFailover: () => true, observeUsage: true,
    onResult: row => results.push(row), onRequest: row => records.push(row) });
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
  const send = () => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer pool' },
    body: requestBody,
    signal: AbortSignal.timeout(4000),
  });
  return { calls, faults: () => health.snapshot().filter(fault => fault.id === 'alpha'), records, results, send };
}

test('a relay TLS handshake failure is a connection fault, not a generated answer', () => {
  const fault = failureOf(500, JSON.parse(relayBody), {}, 1000);
  assert.deepEqual(fault, { reason: 'connection', until: null, replay: true });
  // Nothing was generated, so it must never be scoped to the whole pool.
  assert.equal(fault.shared, undefined);
});

test('an upstream 500 without a transport signature stays unclassified', () => {
  const payload = { error: { type: 'server_error', message: 'internal error' } };
  assert.equal(failureOf(500, payload, {}, 1000), null);
});

test('a hosted tool call moves to a healthy account when the exit cannot reach the model', async t => {
  const f = await fixture(t, { reply: (res, id) => id === 'alpha' ? relayDown(res) : ok(res) });
  const response = await f.send();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), completed);
  // Three attempts on the original account, then one successful move.
  assert.deepEqual(f.calls, ['alpha', 'alpha', 'alpha', betaId]);
  assert.deepEqual([f.results.at(-1).id, f.results.at(-1).status], [betaId, 200]);
  assert.deepEqual(f.records.map(row => [row.account, row.success, row.retried]), [[betaId, true, true]]);
  // The failing exit is paused for later requests instead of being retried blindly.
  assert.deepEqual(f.faults().map(fault => [fault.id, fault.reason]), [['alpha', 'connection']]);
});

test('a later request skips the account whose exit keeps failing', async t => {
  const f = await fixture(t, { reply: (res, id) => id === 'alpha' ? relayDown(res) : ok(res) });
  await (await f.send()).text();
  const before = f.calls.length;
  const second = await f.send();
  assert.equal(second.status, 200);
  await second.text();
  assert.deepEqual(f.calls.slice(before), [betaId]);
});

test('a genuine upstream 500 keeps a hosted tool call on its own account', async t => {
  const f = await fixture(t, { reply: plainFailure });
  const response = await f.send();
  assert.equal(response.status, 500);
  await response.text();
  // A real upstream failure may have advanced state: no cross-account replay.
  assert.deepEqual(f.calls, ['alpha']);
});
