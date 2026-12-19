import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { openPrivateLogin } from './private-login.mjs';

const url = 'https://auth.openai.com/oauth/authorize?state=private-fixture';

async function fixture(t, respond, overrides = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'uma-private-test-'));
  const controller = new AbortController();
  const launches = [], commands = [], signals = [], ports = [];
  const options = {
    temp, find: () => '/fixture/chrome', check: port => ports.push(port),
    run(path, args, options) {
      launches.push({ path, args, options });
      const input = new PassThrough(), output = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        pid: 123, stdio: [null, null, null, input, output],
        kill(signal) { signals.push(signal); child.signalCode = signal; queueMicrotask(() => child.emit('close')); },
      });
      input.on('data', chunk => {
        assert.equal(chunk.at(-1), 0);
        const command = JSON.parse(chunk.subarray(0, -1));
        commands.push(command);
        queueMicrotask(() => respond(command, output, child));
      });
      return child;
    },
    ...overrides,
  };
  const sessions = [];
  const open = () => {
    const session = openPrivateLogin(url, 17891, controller.signal, options);
    sessions.push(session);
    return session;
  };
  t.after(async () => {
    controller.abort();
    try { await Promise.all(sessions.map(s => s.closed)); }
    finally { await rm(temp, { recursive: true, force: true }); }
  });
  return { temp, controller, launches, commands, signals, ports, open };
}

test('private Chrome uses distinct profiles, a bound incognito context and loopback callbacks', async t => {
  const f = await fixture(t, ({ id }, output) => {
    const result = id === 1 ? { browserContextId: 'private' } : { targetId: 'window' };
    const reply = JSON.stringify({ id, result });
    output.write('{}\0' + reply.slice(0, 4));
    output.write(reply.slice(4) + '\0');
  });
  const first = f.open();
  assert.equal(await first.ready, true);
  const second = f.open();
  assert.equal(await second.ready, true);
  assert.deepEqual(f.ports, [17891, 17891]);
  const proxy = 'http://127.0.0.1:17891', bypass = 'localhost;127.0.0.1;[::1]';
  const profiles = new Set();
  for (const { path, args, options } of f.launches) {
    assert.equal(path, '/fixture/chrome');
    assert.deepEqual(options.stdio, ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']);
    assert.ok(args.includes('--remote-debugging-pipe'));
    assert.ok(!args.some(arg => arg.includes('debugging-port') || arg.includes('private-fixture')));
    assert.ok(args.includes('--proxy-server=' + proxy));
    assert.ok(args.includes('--proxy-bypass-list=' + bypass));
    const profile = args.find(arg => arg.startsWith('--user-data-dir=')).split('=')[1];
    assert.equal((await stat(profile)).mode & 0o077, 0);
    profiles.add(profile);
  }
  assert.equal(profiles.size, 2);
  const pair = [
    { id: 1, method: 'Target.createBrowserContext', params: { disposeOnDetach: true, proxyServer: proxy, proxyBypassList: bypass } },
    { id: 2, method: 'Target.createTarget', params: { browserContextId: 'private', url, newWindow: true } },
  ];
  assert.deepEqual(f.commands, [...pair, ...pair]);
  f.controller.abort();
  await Promise.all([first.closed, second.closed]);
  assert.deepEqual(f.signals, ['SIGTERM', 'SIGTERM']);
  assert.deepEqual(await readdir(f.temp), []);
});

for (const [name, respond, overrides] of [
  ['unavailable local proxy', undefined, { check() { throw new Error('offline'); } }],
  ['missing executable', undefined, { run() { throw new Error('missing'); } }],
  ['early exit', (_, output, child) => { child.exitCode = 1; child.emit('close'); }],
  ['context rejected', (_, output) => output.write('{"id":1,"error":{}}\0')],
  ['invalid context', (_, output) => output.write('{"id":1,"result":{}}\0')],
  ['window rejected', ({ id }, output) => output.write(id === 1
    ? '{"id":1,"result":{"browserContextId":"private"}}\0' : '{"id":2,"error":{}}\0')],
  ['timeout', () => {}, { timeout: 50 }],
]) {
  test('private login rejects and cleans up on ' + name, async t => {
    const f = await fixture(t, respond, overrides);
    const session = f.open();
    assert.equal(await session.ready, false);
    await session.closed;
    assert.deepEqual(await readdir(f.temp), []);
    if (name !== 'window rejected') assert.ok(!JSON.stringify(f.commands).includes(url));
  });
}
