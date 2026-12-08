import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runLaunchAgent } from './launch-agent.mjs';
import { startResident } from './resident.mjs';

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
