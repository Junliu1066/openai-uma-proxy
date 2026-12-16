import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runLaunchAgent } from './launch-agent.mjs';
import { startResident } from './resident.mjs';
import { routingIdentity } from '../pool/accounts.mjs';
import { quotaAvailability } from '../pool/quota-availability.mjs';
import { quotaStore } from '../pool/health-store.mjs';
import { createQuotaReader } from './quota-reader.mjs';

test('resident starts only the named account before opening the gateway', async () => {
  const seen = [];
  const service = { action: async input => seen.push(input), close: async () => seen.push('closed') };
  const failure = () => {};
  const resident = await startResident('primary', { accounts: () => [{id:'secondary'}, {id:'primary'}], onFailure: failure, createService: options => {
    assert.equal(options.residentFixed, true);
    assert.deepEqual(options.accounts(), [{id:'primary'}]);
    assert.equal(options.onUnexpectedExit, failure);
    return service;
  } });
  assert.equal(resident, service);
  assert.deepEqual(seen, [{action:'start',ids:['primary']}, {action:'gateway-start',ids:[]}]);
  await resident.close();
  assert.equal(seen.at(-1), 'closed');
});

test('startup conflicts release the resident service without trying another account', async () => {
  const seen = [];
  await assert.rejects(startResident('primary', { createService: () => ({
    action: async ({action}) => { seen.push(action); throw Object.assign(new Error('port busy'), {code:'port_in_use'}); },
    close: async () => seen.push('closed'),
  }) }), {code:'port_in_use'});
  assert.deepEqual(seen, ['start', 'closed']);
});

test('invalid account alias is rejected before touching the service', async () => {
  await assert.rejects(startResident('../secret', {createService: () => assert.fail('must not start')}), /已入池账号别名/);
});

const row = (id, port, enabled = true) => ({ id, port, enabled });

async function until(assertion) {
  for (let i = 0; i < 100; i++) {
    if (assertion()) return;
    await delay(10);
  }
  assert.fail('resident did not reconcile');
}

test('resident pool skips unavailable and disabled accounts, then reconciles inventory and exits', async t => {
  let rows = [row('busy', 18400), row('primary', 18401), row('disabled', 18402, false)];
  let childExit;
  let catalogAvailable = true;
  const seen = [];
  const resident = await startResident('--pool', {
    reconcileIntervalMs: 5,
    accounts: () => {
      if (!catalogAvailable) throw new Error('catalog unavailable');
      return rows;
    },
    onFailure: () => assert.fail('pool failures must not stop the gateway'),
    createService: ({ residentPool, accounts, onUnexpectedExit }) => {
      assert.equal(residentPool, true);
      assert.deepEqual(accounts(), rows);
      childExit = onUnexpectedExit;
      return {
        async action({ action, ids: [id] }) {
          seen.push(id ? `${action}:${id}` : action);
          if (id === 'busy') throw Object.assign(new Error('port busy'), { code: 'port_in_use' });
        },
        async close() {},
      };
    },
  });
  t.after(() => resident.close());
  await until(() => seen.includes('start:primary'));
  assert.deepEqual(seen.slice(0, 3), ['gateway-start', 'start:busy', 'start:primary']);
  assert(!seen.includes('start:disabled'));
  catalogAvailable = false;
  await delay(20);
  assert(!seen.includes('stop:primary'));

  catalogAvailable = true;
  rows = [row('secondary', 18403), row('disabled', 18402)];
  await until(() => seen.includes('start:disabled'));
  assert(seen.indexOf('stop:primary') < seen.indexOf('start:secondary'));
  assert(!seen.includes('stop:busy'));
  childExit('secondary');
  await until(() => seen.filter(x => x === 'start:secondary').length === 2);

  rows = [row('secondary', 18404), row('disabled', 18402, false)];
  await until(() => seen.filter(x => x === 'start:secondary').length === 3);
  assert(seen.indexOf('stop:secondary') < seen.lastIndexOf('start:secondary'));
  assert(seen.includes('stop:disabled'));
});

test('closing the resident pool cancels the next pass and prevents remaining starts', async () => {
  const seen = [];
  let releaseStart;
  const pendingStart = new Promise(resolve => { releaseStart = resolve; });
  const resident = await startResident('--pool', {
    reconcileIntervalMs: 5,
    accounts: () => [row('primary', 18401), row('secondary', 18402)],
    createService: () => ({
      async action({ action, ids: [id] }) {
        seen.push(id ? `${action}:${id}` : action);
        if (action === 'start') await pendingStart;
      },
      async close() { seen.push('closed'); releaseStart(); },
    }),
  });
  await Promise.all([resident.close(), resident.close()]);
  await delay(20);
  assert.deepEqual(seen, ['gateway-start', 'start:primary', 'closed']);
});

test('an empty resident pool keeps the gateway open and starts an account added later', async t => {
  let rows = [];
  const seen = [];
  const resident = await startResident('--pool', {
    reconcileIntervalMs: 5,
    accounts: () => rows,
    createService: () => ({
      async action(input) { seen.push(input); },
      async close() {},
    }),
  });
  t.after(() => resident.close());
  assert.deepEqual(seen, [{ action: 'gateway-start', ids: [] }]);
  rows = [row('newcomer', 18400)];
  await until(() => seen.length === 2);
  assert.deepEqual(seen[1], { action: 'start', ids: ['newcomer'] });
  await resident.close();
  rows = [row('too-late', 18401)];
  await delay(20);
  assert.equal(seen.length, 2);
});

test('pool gateway port conflict closes the service without starting any account', async () => {
  const seen = [];
  await assert.rejects(startResident('--pool', {
    accounts: () => [row('primary', 18401)],
    createService: () => ({
      async action({ action }) {
        seen.push(action);
        throw Object.assign(new Error('port busy'), { code: 'gateway_unavailable' });
      },
      async close() { seen.push('closed'); },
    }),
  }), { code: 'gateway_unavailable' });
  assert.deepEqual(seen, ['gateway-start', 'closed']);
});

test('idle pool checks resets after startup and retries a failed pass without new traffic', async t => {
  const seen = [];
  const resident = await startResident('--pool', {
    reconcileIntervalMs: 5,
    accounts: () => [row('primary', 18401)],
    createService: () => ({
      async action({ action }) { seen.push(action); },
      refreshResetQuotas() {
        seen.push('reset');
        if (seen.length === 3) {
          throw new Error('catalog changed');
        }
      },
      async close() {},
    }),
  });
  t.after(() => resident.close());
  await until(() => seen.length >= 4);
  assert.deepEqual(seen.slice(0, 4), ['gateway-start', 'start', 'reset', 'reset']);
});

const reset = 1_800_000_000_000;
const period = (usedPercent, time = reset, windowSeconds = 18000) => ({
  usedPercent, windowSeconds, resetAt: new Date(time).toISOString(),
});
const restored = () => ({ primary: period(20, reset + 18_000_000) });

function resetFixture(t, count = 1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'uma-reset-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rows = Array.from({ length: count }, (_, i) => ({
    ...row(`test-${i}`, 18400 + i), environment: { proxyPort: 17900 + i },
  }));
  const store = quotaAvailability(root);
  const owner = id => routingIdentity(root, id);
  const block = (id, value = { primary: period(100) }) => {
    assert.equal(store.record(id, owner(id), value, reset - 100, reset - 50), true);
  };
  for (const { id } of rows) {
    const auth = join(root, 'accounts', id, 'auth');
    mkdirSync(auth, { recursive: true, mode: 0o700 });
    const claims = { sub: id, 'https://api.openai.com/auth': {
      chatgpt_user_id: id, chatgpt_account_id: id, chatgpt_plan_type: 'team',
    } };
    writeFileSync(join(auth, 'fixture.json'), JSON.stringify({
      type: 'codex', account_id: id, plan_type: 'team', refresh_token: 'fixture',
      access_token: `fake.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.invalid`,
    }), { mode: 0o600 });
    block(id);
  }
  const calls = [], history = [], events = [];
  const state = { time: reset, authorized: () => true, read: restored };
  const reader = () => createQuotaReader({
    root, availability: quotaAvailability(root), now: () => state.time,
    checkAuthorized: id => state.authorized(id), generations: new Map(),
    event: name => events.push(name), getHistory: () => ({ recordQuota: id => history.push(id) }),
    readQuota(_, id, options) {
      calls.push({ id, ...options });
      return state.read(id, options);
    },
  });
  const blocked = id => store.snapshot().get(id).get(owner(id));
  return { root, store, rows, calls, history, state, reader, blocked, owner, events };
}

test('reset survives restart, deduplicates reads and only releases on official evidence', async t => {
  const f = resetFixture(t);
  const { id } = f.rows[0];
  const before = f.reader();
  f.state.time--;
  before.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.equal(f.calls.length, 0);
  before.stop();
  f.state.time++;
  const reader = f.reader();
  const pending = Promise.withResolvers();
  f.state.read = () => pending.promise;
  reader.refreshResetQuotas(f.rows, () => true);
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.equal(f.blocked(id), true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].usageOnly, true);
  pending.resolve(restored());
  await flush();
  assert.equal(f.blocked(id), false);
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.deepEqual(f.history, [id]);
  assert.equal(f.calls.length, 1);
});

test('reset failures stay blocked across restart and retry only at the persisted deadline', async t => {
  const f = resetFixture(t);
  const { id } = f.rows[0];
  const reader = f.reader();
  f.state.read = () => { throw Object.assign(new Error('failed'), { status: 429 }); };
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.equal(f.blocked(id), true);
  assert.deepEqual(f.events, ['usage']);
  reader.stop();
  const next = f.reader();
  f.state.time += 5 * 60_000 - 1;
  next.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.equal(f.calls.length, 1);
  f.state.time++;
  f.state.read = restored;
  next.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.equal(f.blocked(id), false);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.history, [id]);
});

test('quota Retry-After survives restart and blocks forecasts, resets and manual reads', async t => {
  const f = resetFixture(t, 2);
  const [limited, other] = f.rows;
  const reader = f.reader();
  f.state.read = () => {
    throw Object.assign(new Error('busy'), { status: 429, retryAt: reset + 3_600_000 });
  };
  reader.refreshResetQuotas([limited], () => true);
  await flush();
  reader.stop();
  const next = f.reader();
  f.state.read = restored;
  f.state.time += 300_000;
  next.refreshResetQuotas([limited], () => true);
  await flush();
  assert.equal(f.calls.length, 1);
  next.refresh(limited, f.state.time);
  await flush();
  assert.equal((await next.usage(limited)).issue, 'cooldown');
  assert.equal((await next.usage(other)).error, null);
  assert.deepEqual(f.calls.map(c => c.id), [limited.id, other.id]);
  assert.equal(f.blocked(limited.id), true);
  f.state.time = reset + 3_600_000;
  next.refreshResetQuotas([limited], () => true);
  await flush();
  assert.equal(f.blocked(limited.id), false);
  assert.deepEqual(f.history, [other.id, limited.id]);
});

test('short Retry-After cannot shorten a reset reservation or delay a newer publication', async t => {
  const f = resetFixture(t, 2);
  const [short, newer] = f.rows;
  const reader = f.reader();
  const late = Promise.withResolvers();
  f.state.read = id => {
    if (id === newer.id) {
      return late.promise;
    }
    throw Object.assign(new Error('busy'), { status: 503, retryAt: reset + 10_000 });
  };
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.equal(f.store.record(newer.id, f.owner(newer.id), restored(), reset, reset), true);
  late.reject(Object.assign(new Error('late'), { status: 503, retryAt: reset + 3_600_000 }));
  await flush();
  f.state.time += 10_000;
  f.state.read = restored;
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.equal(f.calls.length, 2);
  f.state.time += 30_000;
  reader.refresh(short, f.state.time);
  await flush();
  assert.equal(f.calls.length, 2, 'forecast must not bypass the automatic five-minute wait');
  assert.equal((await reader.usage(newer)).error, null);
  assert.equal((await reader.usage(short)).error, null, 'local reservation is not a manual ban');
  assert.deepEqual(f.history, [newer.id, short.id]);
});

test('overlapping failures keep the longer Retry-After unless cancelled or invalidated', async t => {
  const f = resetFixture(t, 4);
  const [long, short, invalid, stopped] = f.rows;
  const reader = f.reader();
  const pending = Promise.withResolvers();
  f.state.read = (id, options) => {
    if (options.usageOnly) {
      return pending.promise;
    }
    const retryAt = reset + (id === long.id ? 10_000 : 3_600_000);
    throw Object.assign(new Error('busy'), { status: 503, retryAt });
  };
  reader.refreshResetQuotas([long, short], () => true);
  await flush();
  await Promise.all([reader.usage(long), reader.usage(short)]);
  pending.reject(Object.assign(new Error('late'), { status: 429, retryAt: reset + 900_000 }));
  await flush();
  const abort = Promise.withResolvers();
  f.state.read = () => abort.promise;
  reader.refreshResetQuotas([invalid, stopped], () => true);
  await flush();
  reader.invalidate(invalid.id);
  reader.stop();
  abort.reject(Object.assign(new Error('late'), { status: 429, retryAt: reset + 3_600_000 }));
  await flush();
  const due = time => f.store.dueResets(reset + time).map(r => r.account);
  assert.deepEqual(due(300_000), [invalid.id, stopped.id]);
  assert.deepEqual(due(900_000), [long.id, invalid.id, stopped.id]);
  assert.deepEqual(f.history, []);
});

test('first quota Retry-After is not a reading or evidence to clear another identity', async t => {
  const f = resetFixture(t);
  quotaStore(f.root).change(() => []);
  const [target] = f.rows;
  f.state.read = () => {
    throw Object.assign(new Error('busy'), { status: 503, retryAt: reset + 3_600_000 });
  };
  await f.reader().usage(target);
  assert.equal(f.store.snapshot().size, 0);
  assert.equal(f.store.replacedFaults(f.owner)({ id: target.id, owner: 'old', since: 0 }), false);
  const next = f.reader();
  next.refresh(target, reset);
  await flush();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.history, []);
});

test('reset selects the exhausted window and accepts old rows without guessing recovery', async t => {
  const f = resetFixture(t, 3);
  const [weekly, legacy, unknown] = f.rows.map(r => r.id);
  const week = reset + 604_000_000;
  assert.equal(f.store.record(weekly, f.owner(weekly), {
    primary: period(50), secondary: period(100, week, 604800),
  }, reset - 40, reset - 30), true);
  quotaStore(f.root).change(rows => rows.map(r => {
    if (r.account === legacy || r.account === unknown) {
      delete r.exhaustedReset;
    }
    if (r.account === unknown) {
      delete r.periods;
    }
    return r;
  }));
  const reader = f.reader();
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.deepEqual(f.calls.map(c => c.id), [legacy]);
  assert.equal(f.blocked(weekly), true);
  f.state.time += 15 * 60_000;
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.deepEqual(f.calls.map(c => c.id), [legacy, unknown]);
  assert.equal(f.blocked(unknown), true, 'legacy holds need both official periods');
  assert.deepEqual(f.history, [legacy]);
  assert.deepEqual(f.store.dueResets(week).map(r => r.account).sort(), [weekly, unknown].sort());
});

test('reset only checks active bound identities and rechecks copied exit after authorization', async t => {
  const f = resetFixture(t, 6);
  const [disabled, unbound, stopped, changed, denied, rebound] = f.rows;
  disabled.enabled = false;
  delete unbound.environment;
  writeFileSync(join(f.root, 'accounts', changed.id, 'workspace-blocked'), 'blocked');
  const checked = [];
  f.state.authorized = id => {
    checked.push(id);
    return id !== denied.id;
  };
  const reader = f.reader();
  reader.refreshResetQuotas(f.rows, candidate => candidate.id !== stopped.id &&
    candidate.environment.proxyPort === f.rows.find(r => r.id === candidate.id).environment.proxyPort);
  rebound.environment.proxyPort++;
  await flush();
  assert.deepEqual(checked, [denied.id, rebound.id]);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.history, []);
});

test('reset bounds in-flight reads and rotates past failed accounts even on slow passes', async t => {
  const f = resetFixture(t, 5);
  const reader = f.reader();
  const pending = Promise.withResolvers();
  f.state.read = () => pending.promise;
  const pass = async () => {
    reader.refreshResetQuotas(f.rows, () => true);
    await flush();
  };
  await pass();
  await pass();
  assert.equal(f.calls.length, 2);
  pending.reject(new Error('offline'));
  await flush();
  f.state.time += 6 * 60_000;
  await pass();
  assert.equal(f.calls.length, 4);
  f.state.time += 6 * 60_000;
  await pass();
  assert.deepEqual(f.calls.slice(0, 5).map(c => c.id), f.rows.map(r => r.id));
  assert.deepEqual(f.history, []);
});

test('manual usage wins both orderings and a superseded reset cannot publish a second sample', async t => {
  const f = resetFixture(t, 2);
  const reader = f.reader();
  const [manual, background] = f.rows;
  const pending = Promise.withResolvers();
  f.state.read = (id, options) => options.usageOnly || id === manual.id ? pending.promise : restored();
  const first = reader.usage(manual);
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.deepEqual(f.calls.map(c => c.usageOnly), [false, true]);
  assert.equal((await reader.usage(background)).error, null);
  pending.resolve(restored());
  assert.equal((await first).error, null);
  await flush();
  assert.deepEqual(f.history, [background.id, manual.id]);
  assert.equal(f.calls.length, 3);
});

test('reset ignores a cross-process publication and aborts late reads when stopped', async t => {
  const f = resetFixture(t, 2);
  const reader = f.reader();
  const [external, closing] = f.rows;
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  f.state.read = id => id === external.id ? first.promise : second.promise;
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.equal(f.store.record(external.id, f.owner(external.id), restored(), reset, reset), true);
  first.resolve({ primary: period(100, reset + 18_000_000) });
  await flush();
  assert.equal(f.blocked(external.id), false);
  reader.stop();
  assert.equal(f.calls[1].signal.aborted, true);
  second.resolve(restored());
  f.state.time += 6 * 60_000;
  reader.refreshResetQuotas(f.rows, () => true);
  await flush();
  assert.equal(f.blocked(closing.id), true);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.history, []);
});

function launchFixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'uma-launch-agent-test-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'Library'), { mode: 0o700 });
  const label = 'com.uma.openai-uma-proxy.resident';
  const path = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const resident = fileURLToPath(new URL('./resident.mjs', import.meta.url));
  const executable = '/fake/node';
  const probes = [];
  const changes = [];
  let loadedTarget;
  const run = (args, overrides) => runLaunchAgent(args, {
    platform: 'darwin', identity: () => ({ uid: process.getuid(), homedir: home }),
    executable, accounts: () => [row('primary', 18401)],
    probe: async port => { probes.push(port); },
    call(command, ...args) {
      if (command === 'print') {
        if (loadedTarget === undefined) return { status: 113, stderr: `Could not find service "${label}"` };
        return { status: 0, stdout: `\tpath = ${path}\n\tstate = running\n\targuments = {\n\t\t${executable}\n\t\t${resident}\n\t\t${loadedTarget}\n\t}\n` };
      }
      changes.push(command);
      if (command === 'bootstrap') {
        assert.equal(args[1], path);
        const strings = Array.from(readFileSync(path, 'utf8').matchAll(/<string>([^<]*)<\/string>/g), match => match[1]);
        loadedTarget = strings[3];
      } else if (command === 'bootout') loadedTarget = undefined;
      else assert.fail(`unexpected launchctl command: ${command}`);
      return { status: 0 };
    },
    ...overrides,
  });
  return { run, path, probes, changes, overwriteJobTarget: target => { loadedTarget = target; } };
}

for (const [target, description, ports] of [
  ['--pool', /号池模式，自动切换/, [18316]],
  ['primary', /固定账号 primary，不自动切换/, [18316, 18401]],
]) {
  test(`LaunchAgent installs, reports and uninstalls ${target} with no credentials`, async t => {
    const { run, path, probes, changes } = launchFixture(t);
    assert.match(await run(['install', target]), description);
    assert.deepEqual(probes, ports);
    assert.equal(lstatSync(path).mode & 0o777, 0o600);
    assert.match(await run(['status']), description);
    await assert.rejects(run(['install', target === '--pool' ? 'primary' : '--pool']), /拒绝覆盖/);
    assert.match(await run(['uninstall']), /已卸载/);
    assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
    assert.deepEqual(changes, ['bootstrap', 'bootout']);
  });
}

test('LaunchAgent refuses to unload a job whose mode differs from its plist', async t => {
  const { run, path, changes, overwriteJobTarget } = launchFixture(t);
  await run(['install', '--pool']);
  overwriteJobTarget('primary');
  await assert.rejects(run(['uninstall']), /标签冲突/);
  assert(lstatSync(path).isFile());
  assert.deepEqual(changes, ['bootstrap']);
});

test('LaunchAgent refuses pool installation when the gateway port is occupied', async t => {
  const { run, path, changes } = launchFixture(t);
  await assert.rejects(run(['install', '--pool'], { probe: async port => {
    assert.equal(port, 18316);
    throw new Error('端口冲突');
  } }), /端口冲突/);
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(changes, []);
});
