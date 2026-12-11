import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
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
const completed = 'event: response.completed\ndata: ' + JSON.stringify({
  type: 'response.completed',
  response: {
    id: 'resp_fixture', status: 'completed',
    output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 3, output_tokens: 2 },
  },
}) + '\n\n';

// Private state roots are permission-checked, exactly like the live gateway.
function stateRoot() {
  const root = mkdtempSync(join(tmpdir(), 'uma-quota-scope-'));
  for (const name of ['routing-health', 'routing-quota']) mkdirSync(join(root, name), { mode: 0o700 });
  return root;
}
function writeState(root, dir, file, rows) {
  writeFileSync(join(root, dir, file), JSON.stringify({ version: 1, rows }), { mode: 0o600 });
}
function quotaFault({ id, owner, until }) {
  return { id, model: null, reason: 'quota', since: Date.now() - 60_000, until, count: 1,
    version: randomUUID(), alternate: null, outcome: null, credential: null, leaseUntil: 0, owner };
}
function quotaReading({ account, owner, blocked, blockedStopped }) {
  return { account, owner, started: blockedStopped, at: Date.now() - 30_000, blocked,
    required: blocked ? ['primary', 'secondary'] : [] };
}

async function backend(handler) {
  for (let port = 18760; port < 18790; port++) {
    const server = createServer(handler);
    server.listen(port, '127.0.0.1');
    try { await once(server, 'listening'); return server; }
    catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw new Error('fixture ports are occupied');
}

async function fixture(t, { reading }) {
  const calls = [], records = [];
  const handler = id => async (req, res) => {
    for await (const chunk of req);
    calls.push(id);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(completed);
  };
  const alpha = await backend(handler('alpha'));
  const beta = await backend(handler(betaId));
  const rows = [{ id: 'alpha', port: alpha.address().port, enabled: true },
    { id: betaId, port: beta.address().port, enabled: true }];
  const root = stateRoot();
  const identity = id => id === 'alpha' ? ownerA : ownerB;
  writeState(root, 'routing-health', 'faults.json', [quotaFault({ id: 'alpha', owner: ownerA, until: Date.now() + 3_600_000 })]);
  writeState(root, 'routing-quota', 'availability.json', [reading]);
  const health = createHealth({ root, identity });
  const proxy = gateway({ root, accounts: () => rows, backendKey: id => id === 'alpha' ? keyA : keyB,
    identity, health, poolAuthorize: key => key === 'pool', allowFailover: () => false,
    // The resident gateway persists bindings, which is what enables the quota store.
    persistBindings: true, observeUsage: true, onRequest: row => records.push(row) });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    return Promise.all([proxy, alpha, beta].map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  });
  const send = () => fetch(`http://127.0.0.1:${proxy.address().port}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer pool' },
    body: JSON.stringify({ model: 'fixture', stream: true }),
    signal: AbortSignal.timeout(4000),
  });
  return { calls, records, send };
}

test('one account held by its own official reading does not stop the pool', async t => {
  const f = await fixture(t, { reading: quotaReading({ account: 'alpha', owner: ownerA, blocked: true, blockedStopped: Date.now() - 120_000 }) });
  const response = await f.send();
  assert.equal(response.status, 200);
  await response.text();
  // The held account is skipped and the request is served by the account with quota.
  assert.deepEqual(f.calls, [betaId]);
  assert.equal(f.records.length, 1);
  assert.equal(f.records[0].account, betaId);
});

test('an unconfirmed quota fault without a hold still restricts the whole pool', async t => {
  const f = await fixture(t, { reading: quotaReading({ account: 'alpha', owner: ownerA, blocked: false, blockedStopped: 0 }) });
  const response = await f.send();
  // Ownership is unknown, so the pool keeps the conservative shared restriction.
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('retry-after')) > 0);
  await response.text();
  assert.deepEqual(f.calls, []);
});
