import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHealth } from './health.mjs';
import { gateway } from './gateway.mjs';
import { quotaAvailability } from './quota-availability.mjs';

test('fresh quota resolves persisted weekly reset jitter after the five-hour hold expires', t => {
  const root = stateRoot();
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const now = Date.now(), week = now + 4 * 86400000;
  const period = (slot, seconds, reset) => ({slot, seconds, reset, plan:'team'});
  writeState(root, 'routing-quota', 'availability.json', [{account:'alpha', owner:ownerA,
    started:now-61000, at:now-60000, blocked:true, required:['primary','secondary'],
    periods:[period('primary',18000,now-30000), period('secondary',604800,week),
      period('secondary',604800,week+2000)]}]);
  const store = quotaAvailability(root);
  // The upstream idle window starts 50ms into a 100ms request.
  const reading = {planType:'team', primary:{windowSeconds:18000, usedPercent:0, resetAt:new Date(now+18000050).toISOString()},
    secondary:{windowSeconds:604800, usedPercent:47, resetAt:new Date(week).toISOString()}};
  const record = value => store.record('alpha',ownerA,value,now,now+100);
  assert.equal(store.record('alpha',ownerA,reading,now-60000,now+100),false);
  assert.equal(store.record('alpha',ownerA,reading,now-30001,now+100),false);
  assert.equal(record({...reading,primary:{...reading.primary,resetAt:new Date(now+18000101).toISOString()}}),false);
  assert.equal(record({...reading,secondary:null}),false);
  assert.equal(record({...reading,planType:'other'}),false);
  assert.equal(record({...reading,secondary:{...reading.secondary,resetAt:new Date(week-1000).toISOString()}}),false);
  assert.equal(store.snapshot().get('alpha').get(ownerA),true);
  assert.equal(record(reading),true);
  assert.equal(store.snapshot().get('alpha').get(ownerA),false);
});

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

function trialFixture(t) {
  const root = stateRoot();
  t.after(() => rmSync(root, { recursive:true, force:true }));
  writeState(root, 'routing-quota', 'availability.json', []);
  const fault = { id:'alpha', owner:ownerA, since:1000, until:2000 };
  const usage = { planType:'team', limitReached:false,
    primary:{ windowSeconds:604800, usedPercent:99.99, resetAt:new Date(500000).toISOString() },
    secondary:{ windowSeconds:18000, usedPercent:0, resetAt:new Date(400000).toISOString() } };
  const quota = quotaAvailability(root);
  const publish = (value = usage, started = 2000, at = 3000) =>
    assert.equal(quota.record('alpha', ownerA, value, started, at), true);
  return { root, fault, usage, quota, publish };
}

test('复测证据按查询开始时间核对故障与截止，按接收时间核对 120 秒', t => {
  const { root, fault, usage, quota, publish } = trialFixture(t);
  const read = (changes, now = 3000) => quota.trialReading({ ...fault, ...changes }, now);
  publish(usage, 999);
  assert.equal(read(), null);
  publish(usage, 1000);
  assert.equal(read({ until:1000 }), null);
  publish(usage, 1999);
  assert.equal(read(), null);
  publish();
  const entry = quota.view().samples.get('alpha').get(ownerA);
  assert.equal(entry.value.primary.usedPercent, 100);
  assert.equal('started' in entry, false);
  const proof = { version:entry.version, started:2000, at:3000 };
  assert.deepEqual(read(), proof);
  assert.deepEqual(quotaAvailability(root).trialReading(fault, 122999), proof);
  assert.equal(read({}, 123000), null);
  assert.equal(read({}, 2999), null);
  assert.equal(read({}, 3000.5), null);
  for (const changes of [{ id:'beta' }, { owner:ownerB }, { since:999.5 }, { until:null }, { until:1999.5 }]) {
    assert.equal(read(changes), null);
  }
  publish();
  assert.notEqual(read().version, proof.version);
});

test('复测必须同时具备未过期且未耗尽的五小时与周窗口', t => {
  const { fault, usage, quota, publish } = trialFixture(t);
  const read = (now = 3000) => quota.trialReading(fault, now);
  publish({ ...usage, primary:null });
  assert.equal(read(), null);
  publish({ ...usage, primary:usage.secondary });
  assert.equal(read(), null);
  publish({ ...usage, secondary:{ ...usage.secondary, resetAt:null } });
  assert.equal(read(), null);
  publish({ ...usage, secondary:{ ...usage.secondary, resetAt:new Date(4000).toISOString() } });
  assert.ok(read(3999));
  assert.equal(read(4000), null);
  publish({ ...usage, primary:{ ...usage.primary, usedPercent:100 } });
  assert.equal(read(), null);
});

test('复测拒绝重复、损坏、旧版或写入中的额度记录，不修改账本', t => {
  const { root, fault, quota, publish } = trialFixture(t);
  publish();
  const dir = join(root, 'routing-quota'), file = join(dir, 'availability.json');
  const original = readFileSync(file, 'utf8');
  const [row] = JSON.parse(original).rows;
  const read = () => quota.trialReading(fault, 3000);
  for (const patch of [{ started:1999.5 }, { started:2000.5 }, { started:3001 }, { at:3000.5 },
    { blocked:true }, { required:['primary'] }, { sample:undefined }, { readingVersion:undefined },
    { readingVersion:'-'.repeat(36) }, { sample:{ ...row.sample, at:2999 } }]) {
    writeState(root, 'routing-quota', 'availability.json', [{ ...row, ...patch }]);
    assert.equal(read(), null);
  }
  writeState(root, 'routing-quota', 'availability.json', [row, row]);
  assert.equal(read(), null);
  writeFileSync(file, '{');
  assert.equal(read(), null);
  writeFileSync(file, original);
  assert.ok(read());
  mkdirSync(join(dir, 'write.lock'), { mode:0o700 });
  assert.equal(read(), null);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.deepEqual(readdirSync(dir).sort(), ['availability.json', 'write.lock']);
  assert.deepEqual(readdirSync(join(root, 'routing-health')), []);
});

for (const [delay, used, shared] of [[1458,0,false],[1708,17,false],[2001,0,false],[1000,17,true]]) {
  test(`旧短窗耗尽后双窗重新起算，偏差 ${delay}ms，共享=${shared}`, t => {
    const root = stateRoot();
    t.after(() => rmSync(root, {recursive:true,force:true}));
    const now = Date.now(), end = now - 12000000, start = now - (used ? 8762000 : 500);
    const fault = {...quotaFault({id:'alpha',owner:ownerA,until:end+delay}), since:end-600000, shared};
    writeState(root,'routing-health','faults.json',[fault]);
    writeState(root,'routing-quota','availability.json',[{account:'alpha',owner:ownerA,blocked:true,
      started:end-60000,at:end-59000,exhaustedReset:end,required:['primary','secondary'],periods:[
        {slot:'primary',plan:'team',seconds:18000,reset:end},
        {slot:'secondary',plan:'team',seconds:604800,reset:now+300000000}]}]);
    const q=quotaAvailability(root), w=(seconds,usedPercent)=>({windowSeconds:seconds,usedPercent,resetAt:new Date(start+seconds*1000).toISOString()});
    const data={planType:'team',limitReached:false,primary:w(18000,used),secondary:w(604800,used?3:0)};
    const publish=value=>q.record('alpha',ownerA,value,now,now+100);
    assert.equal(publish({...data,secondary:null}),false);
    assert.equal(publish({...data,planType:'plus'}),false);
    assert.equal(publish({...data,secondary:{...data.secondary,resetAt:new Date(start+604799000).toISOString()}}),false);
    assert.equal(q.snapshot().get('alpha').get(ownerA),true);
    assert.equal(publish(data),true);
    assert.equal(q.view().samples.get('alpha').get(ownerA).value.primary.usedPercent,used);
    assert.equal(createHealth({root,identity:()=>ownerA}).snapshot().length,shared || delay>2000 ? 1 : 0);
  });
}

for (const delay of [1458, 2000, 2001]) {
  test(`短窗重置且周窗不变时同步号池状态，偏差 ${delay}ms`, t => {
    const root = stateRoot();
    t.after(() => rmSync(root, { recursive:true, force:true }));
    const now = Date.now(), end = Math.floor(now / 1000) * 1000 - 10000;
    const fault = quotaFault({id:'alpha', owner:ownerA, until:end + delay});
    writeState(root, 'routing-health', 'faults.json', [fault]);
    writeState(root, 'routing-quota', 'availability.json', []);
    const q = quotaAvailability(root), health = createHealth({root, identity:()=>ownerA});
    const reading = (usedPercent, reset) => ({planType:'team', limitReached:usedPercent === 100,
      primary:{windowSeconds:18000, usedPercent, resetAt:new Date(reset).toISOString()},
      secondary:{windowSeconds:604800, usedPercent:16, resetAt:new Date(now+300000000).toISOString()}});
    assert.equal(q.record('alpha', ownerA, reading(100,end), end-5000, end-4900), true);
    const recovered = reading(0, now+18000000);
    assert.equal(q.record('alpha', ownerA, {...recovered,secondary:null}, now, now+10), false);
    assert.equal(q.record('alpha', ownerA, recovered, now+100, now+200), true);
    assert.equal(q.snapshot().get('alpha').get(ownerA), false);
    assert.equal(health.readSnapshot({scopeQuota:true}).faults.length, delay > 2000 ? 1 : 0);
  });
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
