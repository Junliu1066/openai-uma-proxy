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

// A re-authorized account receives a new routing identity. A quota fault recorded
// under the previous identity can never be confirmed or released again, so it must
// not keep the whole pool behind a shared 429 once the current identity has a newer
// official reading.
const oldOwner = 'a'.repeat(64);
const newOwner = 'b'.repeat(64);
const backendKey = 'c'.repeat(64);
const completed = 'event: response.completed\ndata: ' + JSON.stringify({
  type: 'response.completed',
  response: {
    id: 'resp_fixture', status: 'completed',
    output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 3, output_tokens: 2 },
  },
}) + '\n\n';
const appError = response => response.json().then(body => body?.error?.code);

function stateRoot() {
  const root = mkdtempSync(join(tmpdir(), 'uma-quota-identity-'));
  for (const name of ['routing-health', 'routing-quota']) mkdirSync(join(root, name), { mode: 0o700 });
  return root;
}
function writeState(root, dir, file, rows) {
  writeFileSync(join(root, dir, file), JSON.stringify({ version: 1, rows }), { mode: 0o600 });
}
function quotaFault({ id, owner, since }) {
  return { id, model: null, reason: 'quota', since, until: since + 60_000, count: 1, version: randomUUID(),
    alternate: null, outcome: null, credential: null, leaseUntil: 0, owner };
}
const reading = ({ owner, blocked, at, started = at - 60_000 }) =>
  ({ account: 'alpha', owner, started, at, blocked, required: blocked ? ['primary', 'secondary'] : [] });

async function startBackend(requests) {
  const server = createServer(async (req, res) => {
    for await (const chunk of req);
    requests.push(1);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(completed);
  });
  for (let port = 18800; port < 18840; port++) {
    server.listen(port, '127.0.0.1');
    try { await once(server, 'listening'); return server; }
    catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw new Error('fixture ports are occupied');
}

async function fixture(t, { readings, since }) {
  const upstreamRequests = [];
  const alpha = await startBackend(upstreamRequests);
  const rows = [{ id: 'alpha', port: alpha.address().port, enabled: true }];
  const root = stateRoot();
  writeState(root, 'routing-health', 'faults.json', [quotaFault({ id: 'alpha', owner: oldOwner, since })]);
  writeState(root, 'routing-quota', 'availability.json', readings);
  const identity = () => newOwner;
  const health = createHealth({ root, identity });
  const proxy = gateway({ root, accounts: () => rows, backendKey: () => backendKey, identity, health,
    poolAuthorize: key => key === 'pool', allowFailover: () => false, persistBindings: true, observeUsage: true });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    return Promise.all([proxy, alpha].map(server => new Promise(resolve => {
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
  return { health, upstreamRequests, send };
}

test('a fault from a replaced identity no longer blocks the pool once the current identity has a newer reading', async t => {
  const at = Date.now() - 30_000;
  const f = await fixture(t, {
    since: Date.now() - 120_000,
    readings: [reading({ owner: oldOwner, blocked: false, at }), reading({ owner: newOwner, blocked: false, at: at + 5_000 })],
  });
  assert.deepEqual(f.health.readSnapshot().faults, []);
  assert.equal(f.health.sharedProven(), true);
  const response = await f.send();
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(f.upstreamRequests.length, 1);
});

test('a fault from a replaced identity still restrains the pool until the current identity is read', async t => {
  const f = await fixture(t, {
    since: Date.now() - 60_000,
    readings: [reading({ owner: oldOwner, blocked: false, at: Date.now() - 30_000 })],
  });
  assert.equal(f.health.readSnapshot().faults.length, 1);
  const response = await f.send();
  assert.equal(response.status, 429);
  assert.equal(await appError(response), 'upstream_domain_limit');
  assert.equal(f.upstreamRequests.length, 0);
});

test('an official reading older than the fault cannot supersede it', async t => {
  const f = await fixture(t, {
    since: Date.now() - 10_000,
    readings: [reading({ owner: newOwner, blocked: false, at: Date.now() - 30_000 })],
  });
  assert.equal(f.health.readSnapshot().faults.length, 1);
  const response = await f.send();
  assert.equal(response.status, 429);
  await response.text();
});

test('a reading already in flight when a fault starts cannot release the pool', async t => {
  const since = Date.now() - 20_000;
  const f = await fixture(t, { since, readings: [reading({ owner: newOwner, blocked: false, started: since - 1, at: since + 1 })] });
  const response = await f.send();
  assert.equal(response.status, 429);
  assert.equal(await appError(response), 'upstream_domain_limit');
  assert.equal(f.upstreamRequests.length, 0);
});

test('an unchanged identity keeps the fault until its own recovery is confirmed', async t => {
  const at = Date.now() - 30_000;
  const root = stateRoot();
  writeState(root, 'routing-health', 'faults.json', [quotaFault({ id: 'alpha', owner: newOwner, since: at - 60_000 })]);
  writeState(root, 'routing-quota', 'availability.json', [reading({ owner: newOwner, blocked: false, at })]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const health = createHealth({ root, identity: () => newOwner });
  // No confirmedVersion: a same-identity reading alone does not clear the fault.
  assert.equal(health.readSnapshot().faults.length, 1);
});
