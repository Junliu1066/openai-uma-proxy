import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { routingIdentity } from '../pool/accounts.mjs';
import { quotaStore } from '../pool/health-store.mjs';
import { quotaAvailability } from '../pool/quota-availability.mjs';
import { measuredPercent } from '../pool/quota-cycles.mjs';
import { installFixtureIdentity } from '../pool/workspace-fixture.mjs';
import { quotaHeadroom } from './quota-headroom.mjs';
import { createQuotaReader } from './quota-reader.mjs';
import { normalizeUsage } from './usage.mjs';

const row = { id:'alpha', enabled:true, environment:{proxyPort:17910} };
const { id } = row;
const start = 1_800_000_000_000;
const sample = usedPercent => ({ primary:{usedPercent} });
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quota-sync-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  installFixtureIdentity(root,id);
  const owner = routingIdentity(root,id);
  assert.ok(owner);
  const history = [], store = quotaAvailability(root);
  const state = { time:start, read:() => assert.fail('unexpected upstream call') };
  const reader = () => createQuotaReader({ root, availability:quotaAvailability(root), now:() => state.time,
    checkAuthorized:() => true, readQuota:() => state.read(), generations:new Map(), event:() => {},
    getHistory:() => ({recordQuota:(_,__,value) => history.push(value.primary.usedPercent)}),
  });
  return {root, owner, history, store, reader, state};
}

// The resident has no access to the management reader's cache or history.
function runReset(root) {
  const readerUrl = new URL('./quota-reader.mjs',import.meta.url);
  const storeUrl = new URL('../pool/quota-availability.mjs',import.meta.url);
  const source = `
    import { createQuotaReader } from '${readerUrl}';
    import { quotaAvailability } from '${storeUrl}';
    import { setImmediate } from 'node:timers/promises';
    const root = process.argv[1], history = [];
    const reader = createQuotaReader({root, availability:quotaAvailability(root), now:() => ${start + 61_000},
      checkAuthorized:() => true, generations:new Map(), event:() => {},
      readQuota:() => ({planType:'team',primary:{usedPercent:12,windowSeconds:18000,
        resetAt:new Date(${start + 18_060_000}).toISOString()}}),
      getHistory:() => ({recordQuota:id => history.push(id)})});
    reader.refreshResetQuotas([${JSON.stringify(row)}], () => true);
    await setImmediate();
    console.log(JSON.stringify(history));`;
  return JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',source,root],{timeout:5000}));
}

test('resident reset updates a live management reader and a reopened reader without replaying history', async t => {
  const {root,owner,history,store,reader,state} = fixture(t);
  const ui = reader();
  assert.equal(ui.currentUsage(id),undefined);
  state.read = () => ({planType:'team', primary:{usedPercent:100,windowSeconds:18000,
    resetAt:new Date(start + 60_000).toISOString()}, subscription:{active:true,plan:'chatgptteamplan'}});
  const first = await ui.usage(row);
  assert.equal(first.error,null);
  assert.equal(store.snapshot().get(id).get(owner),true);
  assert.deepEqual(runReset(root),[id]);
  state.time += 61_000;
  assert.equal(store.snapshot().get(id).get(owner),false);
  assert.equal(ui.currentUsage(id).value.primary.usedPercent,12);
  const view = store.view();
  const reopened = reader().currentUsage(id,owner,view);
  assert.equal(reopened.value.primary.usedPercent,12);
  assert.equal(reopened.value.subscription.plan,'chatgptteamplan');
  assert.equal(reopened.at,state.time);
  assert.notEqual(first.usageVersion,reopened.version);
  assert.equal(first.usageAt,start);
  assert.deepEqual(history,[100]);
});

test('raw percentages survive JSON without leaking unknown fields or fabricating legacy readings', async t => {
  const {root,owner,reader,state,store} = fixture(t);
  const ui = reader();
  const usage = normalizeUsage({email:'private@example.invalid', plan_type:'team',
    rate_limit:{primary_window:{used_percent:99.99},secondary_window:{used_percent:0}}});
  usage.primary.token = 'hidden-extension';
  usage.subscription = {active:true,plan:'a'.repeat(1000),expiresAt:'hidden-extension',secret:'private'};
  state.read = () => usage;
  const result = await ui.usage(row);
  const saved = quotaStore(root);
  assert.doesNotMatch(JSON.stringify(saved.read()),/private|hidden-extension|a{100}/);
  const entry = reader().currentUsage(id);
  assert.equal(result.usageVersion,entry.version);
  assert.equal(entry.value.primary.usedPercent,100);
  assert.equal(measuredPercent(entry.value.primary),99.99);
  assert.equal(measuredPercent(entry.value.secondary),0);
  assert.ok(quotaHeadroom(entry,start) > 0);
  assert.equal(quotaHeadroom(entry,start+60_000),null);
  assert.equal(store.snapshot().get(id).get(owner),false);
  saved.change(rows => { rows[0].sample.primary.raw = -1; return rows; });
  assert.equal(reader().currentUsage(id),undefined);
  saved.change(rows => { delete rows[0].sample; rows[0].blocked = true; return rows; });
  assert.equal(ui.currentUsage(id),undefined);
  assert.equal(store.view().blocked.get(id).get(owner),true);
});

test('same-millisecond external success replaces local cache, but not under a new identity', async t => {
  const {root,reader,state,history} = fixture(t);
  const first = reader();
  state.read = () => sample(41);
  await first.usage(row);
  state.read = () => sample(0);
  const next = await reader().usage(row);
  assert.equal(first.currentUsage(id).version,next.usageVersion);
  assert.equal(first.currentUsage(id).value.primary.usedPercent,0);
  renameSync(join(root,'accounts',id,'auth'),join(root,'accounts',id,'old-auth'));
  installFixtureIdentity(root,id);
  assert.equal(first.currentUsage(id),undefined);
  assert.deepEqual(history,[41,0]);
});

test('late overlapping exhaustion adds a hold but cannot replace or re-date a newer sample', async t => {
  const {reader,state,store,owner,history} = fixture(t);
  const late = Promise.withResolvers();
  state.read = () => late.promise;
  const delayed = reader().usage(row);
  await flush();
  state.time++;
  state.read = () => sample(35);
  await reader().usage(row);
  state.time++;
  late.resolve(sample(100));
  assert.equal((await delayed).issue,'error');
  const entry = reader().currentUsage(id);
  assert.equal(entry.at,start+1);
  assert.equal(entry.value.primary.usedPercent,35);
  assert.equal(quotaHeadroom(entry,state.time),0);
  assert.equal(store.snapshot().get(id).get(owner),true);
  assert.deepEqual(history,[35]);
  state.time++;
  state.read = () => sample(12);
  assert.equal((await reader().usage(row)).error,null);
  assert.equal(store.snapshot().get(id).get(owner),false);
});

test('a manual read wins concurrent forecast and a failed refresh cannot erase its last reading', async t => {
  const {reader,state,history} = fixture(t);
  const ui = reader(), pending = Promise.withResolvers();
  let calls = 0;
  state.read = () => { calls++; return pending.promise; };
  const manual = ui.usage(row);
  ui.refresh(row,start);
  pending.resolve(sample(40));
  assert.equal((await manual).error,null);
  assert.equal(calls,1);
  state.read = () => { throw Object.assign(new Error('limited'),{status:429,retryAt:start+60_000}); };
  assert.equal((await ui.usage(row)).issue,'cooldown');
  state.read = () => sample(42);
  assert.equal((await reader().usage(row)).issue,'cooldown');
  assert.equal(reader().currentUsage(id).value.primary.usedPercent,40);
  state.time += 60_000;
  assert.equal((await reader().usage(row)).error,null);
  assert.equal(ui.currentUsage(id).value.primary.usedPercent,42);
  assert.deepEqual(history,[40,42]);
});
