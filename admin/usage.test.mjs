import { token } from '../pool/workspace-fixture.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fetchQuota, normalizeUsage, readCredential, requestJson, systemProxy } from './usage.mjs';

const usageFixture = {
  account_id: 'a',
  email: 'fixture@example.invalid',
  plan_type: 'team',
  rate_limit: {
    limit_reached: false,
    primary_window: { used_percent: 12.34, limit_window_seconds: 18000, reset_at: 1_796_572_122 },
    secondary_window: { used_percent: 61, limit_window_seconds: 604800, reset_at: 1_797_096_082 },
  },
  credits: { has_credits: false, unlimited: true },
};
const subscriptionFixture = {
  entitlement: {
    has_active_subscription: true,
    subscription_plan: 'chatgptteamplan',
    expires_at: '2027-01-04T14:12:54+00:00',
    cancels_at: null,
  },
};

test('normalizes both rate-limit windows and the subscription', () => {
  const usage = normalizeUsage(usageFixture, subscriptionFixture);
  assert.equal(usage.email, 'fixture@example.invalid');
  assert.equal(usage.planType, 'team');
  assert.equal(usage.primary.usedPercent, 12.3);
  assert.equal(usage.primary.windowSeconds, 18000);
  assert.equal(usage.primary.resetAt, new Date(1_796_572_122_000).toISOString());
  assert.equal(usage.secondary.usedPercent, 61);
  assert.equal(usage.credits.unlimited, true);
  assert.deepEqual(usage.subscription, {
    active: true, plan: 'chatgptteamplan', expiresAt: '2027-01-04T14:12:54+00:00', cancelsAt: null,
  });
});

test('keeps unknown fields empty instead of guessing them', () => {
  const usage = normalizeUsage({ rate_limit: { primary_window: {} } }, null);
  assert.equal(usage.email, null);
  assert.equal(usage.planType, null);
  assert.equal(usage.primary.usedPercent, null);
  assert.equal(usage.primary.resetAt, null);
  assert.equal(usage.secondary, null);
  assert.equal(usage.subscription, null);
  assert.equal(normalizeUsage(null, null), null);
});

test('clamps impossible percentages', () => {
  const usage = normalizeUsage({ rate_limit: { primary_window: { used_percent: 140 }, secondary_window: { used_percent: -3 } } });
  assert.equal(usage.primary.usedPercent, 100);
  assert.equal(usage.secondary.usedPercent, 0);
});

test('reads the proxy from scutil output', async () => {
  const enabled = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    setImmediate(() => {
      child.stdout.emit('data', 'HTTPEnable : 1\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\n');
      child.emit('exit', 0);
    });
    return child;
  };
  assert.equal(await systemProxy(enabled), 'http://127.0.0.1:7897');
});

test('fails closed when the proxy is disabled', async () => {
  const disabled = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    setImmediate(() => { child.stdout.emit('data', 'HTTPSEnable : 0\n'); child.emit('exit', 0); });
    return child;
  };
  const run = (command, args) => {
    assert.equal(command, '/usr/sbin/scutil');
    assert.deepEqual(args, ['--proxy']);
    return disabled();
  };
  assert.equal(await systemProxy(run), null);
});

function fakeCurl({
  status = 200, body = '{}', stderr = '', exitCode = status >= 100 ? 0 : 1, retryAfter = '',
} = {}) {
  const calls = [];
  const configs = [];
  const run = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    child.stdin = {
      end(config) {
        configs.push(String(config));
        setImmediate(() => {
          if (stderr) child.stderr.emit('data', stderr);
          const hint = config.includes('%header{retry-after}') ? `|${retryAfter}` : '';
          const timing = '|200|0.001|0.000|0.000|12.000';
          child.stdout.emit('data', `${body}__uma_status__${status}${timing}${hint}`);
          child.emit('close', exitCode);
        });
      },
    };
    return child;
  };
  return { run, calls, configs };
}

test('passes the token through stdin so it never reaches argv', async () => {
  const { run, calls, configs } = fakeCurl({ body: '{"ok":true}' });
  const result = await requestJson('/backend-api/wham/usage', { token: 'secret-token', accountId: 'acct-1', proxy: null }, run);
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, '/usr/bin/curl');
  assert.deepEqual(calls[0].args, ['-q', '--config', '-']);
  assert.ok(!calls[0].args.join(' ').includes('secret-token'));
  // The status marker must keep curl's own placeholder, otherwise parsing silently breaks.
  assert.match(configs[0], /write-out = "__uma_status__%\{http_code\}\|%\{http_connect\}/);
});

test('quota and subscription use the account binding with no proxy bypass', async t => {
  const root = await mkdtemp(join(tmpdir(), 'uma-usage-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const auth = join(root, 'accounts', 'alpha', 'auth');
  await mkdir(auth, { recursive: true, mode: 0o700 });
  await writeFile(join(auth, 'fixture.json'), JSON.stringify({ type: 'codex', access_token: token(), account_id: 'a' }), { mode: 0o600 });
  const catalog = join(root, 'accounts.json');
  await writeFile(catalog, JSON.stringify([{ id: 'alpha', port: 18400, enabled: true, environment: { proxyPort: 17901, locale: 'en_US.UTF-8', timezone: 'UTC' } }]), { mode: 0o600 });
  const transport = fakeCurl({ body: JSON.stringify(usageFixture) });
  await fetchQuota(root, 'alpha', { run: transport.run, proxy: 'http://127.0.0.1:7897' });
  assert.equal(transport.configs.length, 2);
  for (const config of transport.configs) {
    assert.match(config, /proxy = "http:\/\/127\.0\.0\.1:17901"/);
    assert.match(config, /noproxy = ""/);
  }
  await writeFile(catalog, '[]');
  await assert.rejects(fetchQuota(root, 'alpha', { run: () => assert.fail('removed account made a network call') }), /账号未登记/);
});

test('unbound pool quota stops before reading credentials or resolving any proxy', async t => {
  const root = await mkdtemp(join(tmpdir(), 'uma-unbound-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // No auth directory: reaching readCredential would produce a credential error instead.
  const run = t.mock.fn(() => assert.fail('unexpected subprocess'));
  for (const enabled of [true, false]) {
    await writeFile(join(root, 'accounts.json'), JSON.stringify([{ id: 'alpha', port: 18400, enabled }]), { mode: 0o600 });
    for (const options of [{}, { proxy: null }, { proxy: 'http://127.0.0.1:7897' }, { usageOnly: true }]) {
      await assert.rejects(fetchQuota(root, 'alpha', { ...options, run }), /尚未绑定独立出口/);
    }
  }
  assert.equal(run.mock.callCount(), 0);
});

test('quota Retry-After only exposes validated 429/503 deadlines, never header text', async () => {
  const time = 1_800_000_000_000;
  const until = time + 3600_000;
  for (const [status, retryAfter, expected] of [
    [429, '3600', until], [503, new Date(until).toUTCString(), until],
    [429, '3600|private', undefined], [503, 'private', undefined], [500, '3600', undefined],
  ]) {
    const { run, configs } = fakeCurl({ status, retryAfter, body: 'private' });
    const options = { token: 'fixture', now: () => time };
    await assert.rejects(requestJson('/usage', options, run), error => {
      assert.equal(error.status, status);
      assert.equal(error.retryAt, expected);
      assert.doesNotMatch(JSON.stringify(error) + error.message, /private|GMT/);
      return true;
    });
    assert.match(configs[0], /%header\{retry-after\}/);
    assert.doesNotMatch(configs[0], /header_json|dump-header/);
  }
});

test('reports an auth failure without echoing the response body', async () => {
  await assert.rejects(
    requestJson('/backend-api/wham/usage', { token: 'secret-token', proxy: null }, fakeCurl({ status: 401, body: '{"detail":"Unauthorized"}' }).run),
    error => error.code === 'auth' && error.status === 401 && !error.message.includes('Unauthorized'),
  );
});

test('a tunnel failure is reported as a network problem, not an account problem', async () => {
  const { run } = fakeCurl({ status: 0 });
  await assert.rejects(
    requestJson('/backend-api/wham/usage', { token: 'secret-token', proxy: null }, run),
    error => error.code === 'network' && !error.status,
  );
});

test('rejects a response with no usable status', async () => {
  await assert.rejects(
    requestJson('/backend-api/wham/usage', { token: 'secret-token', proxy: null }, fakeCurl({ body: 'not json' }).run),
    /无法解析|HTTP 状态/,
  );
});

test('an empty or array envelope is not reported as a quota reading', () => {
  assert.equal(normalizeUsage({}, null), null);
  assert.equal(normalizeUsage([], null), null);
  assert.equal(normalizeUsage({ detail: 'Unauthorized' }, null), null);
  assert.equal(normalizeUsage({ rate_limit: {} }, null), null);
});

test('a transport failure is not trusted even when the body looks complete', async () => {
  const { run } = fakeCurl({ status: 200, body: '{"email":"fixture@example.invalid"}', exitCode: 28 });
  await assert.rejects(
    requestJson('/backend-api/wham/usage', { token: 'secret-token', proxy: null }, run),
    error => error.code === 'network' && error.exitCode === 28,
  );
});

test('a symlinked credential file is refused', async t => {
  const root = await mkdtemp(join(tmpdir(), 'uma-usage-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authDirectory = join(root, 'accounts', 'alpha', 'auth');
  await mkdir(authDirectory, { recursive: true, mode: 0o700 });
  const target = join(root, 'outside.json');
  await writeFile(target, JSON.stringify({ access_token: 'synthetic', account_id: 'a' }), { mode: 0o600 });
  const link = join(authDirectory, 'alpha.json');
  await symlink(target, link);
  assert.throws(() => readCredential(root, 'alpha'), /不安全/);
});

for (const [name, responses, expected] of [
  ['timeout recovers', [28, 200], 2], ['second timeout stops', [28, 28], 2],
  ['TLS handshake recovers', [35, 200], 2], ['repeated TLS failure stops', [35, 35], 2],
  ['certificate verification failure stops', [60], 1], ['mixed failures share one retry', [28, 35], 2],
  ['unauthorized stops', [401], 1], ['rate limited stops', [429], 1],
]) test(name, async t => {
  const root = await mkdtemp(join(tmpdir(), 'uma-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const auth = join(root, 'accounts', 'alpha', 'auth');
  await mkdir(auth, { recursive: true, mode: 0o700 });
  await writeFile(join(auth, 'fixture.json'), JSON.stringify({ access_token: token(), account_id: 'a' }), { mode: 0o600 });
  await writeFile(join(root, 'accounts.json'), JSON.stringify([{ id: 'alpha', enabled: true, port: 18400,
    environment: { proxyPort: 17901, locale: 'en_US.UTF-8', timezone: 'UTC' } }]), { mode: 0o600 });
  const logs = [], transports = [];
  const reading = fetchQuota(root, 'alpha', { usageOnly: true, log: line => logs.push(JSON.parse(line)), run: (...args) => {
    const status = responses[transports.length];
    assert.ok(status);
    const transport = fakeCurl({ status: status < 100 ? 0 : status, exitCode: status < 100 ? status : 0, body: JSON.stringify(usageFixture) });
    transports.push(transport);
    return transport.run(...args);
  } });
  if (responses.at(-1) === 200) assert.ok((await reading).primary);
  else await assert.rejects(reading, err => (err.exitCode ?? err.status) === responses.at(-1));
  assert.equal(transports.length, expected);
  for (const tr of transports) assert.match(tr.configs[0], /proxy = "http:\/\/127\.0\.0\.1:17901"/);
  assert.equal(logs.length, responses.filter(x => x < 100).length);
  for (const [i, log] of logs.entries()) assert.deepEqual(log, { at: new Date(log.at).toISOString(), action: 'quota-network', id: 'alpha',
    proxyPort: 17901, attempt: i+1, exitCode: responses[i], tunnelStatus: 200, connectMs: 1, tlsMs: 0, firstByteMs: 0, totalMs: 12000 });
});

test('quota rejects a mismatched token before transport and a different workspace in the reply', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quota-workspace-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const auth = join(root,'accounts','alpha','auth');
  await mkdir(auth,{recursive:true,mode:0o700});
  await writeFile(join(root,'accounts.json'),JSON.stringify([{id:'alpha',port:18400,enabled:true,
    environment:{proxyPort:17901,locale:'en_US.UTF-8',timezone:'UTC'}}]),{mode:0o600});
  const save = id => writeFile(join(auth,'record.json'), JSON.stringify({account_id:'a',access_token:token(id)}),{mode:0o600});
  await save('b');
  const transport = fakeCurl({body:JSON.stringify({...usageFixture,account_id:'b'})});
  const read = () => fetchQuota(root,'alpha',{usageOnly:true,run:transport.run});
  await assert.rejects(read(), {code:'workspace_mismatch'});
  assert.equal(transport.calls.length,0);
  await save('a');
  await assert.rejects(read(), {code:'workspace_mismatch'});
  assert.equal(transport.calls.length,1);
});
