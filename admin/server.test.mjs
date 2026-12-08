import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { clientKey, inspectResponsesSse } from '../pool/gateway.mjs';
import { createAdminServer } from './server.mjs';
import { createAdminService } from './service.mjs';
import { faultSummary } from './web/dashboard.js';

const backendKey = 'f'.repeat(64);
const syntheticPrivateMarker = 'synthetic-private-marker';
const sse = 'event: response.completed\r\ndata: {"type":"response.completed",\r\ndata: "response":{"output_text":"合成内容 synthetic-private-marker","usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6,"input_tokens_details":{"cached_tokens":0}}}}\r\n\r\n';

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'uma-admin-test-'));
  const rows = [];
  const calls = [];
  let authorized = false;
  let port;
  const upstreamBehavior = new Map();
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  async function reservePort() {
    for (port = 18890; port < 18910; port += 2) {
      const reserved = [];
      try {
        for (const offset of [0, 1]) {
          const server = createServer();
          server.listen(port + offset, '127.0.0.1');
          await once(server, 'listening');
          reserved.push(server);
        }
        return;
      } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
      finally { await Promise.all(reserved.map(server => new Promise(resolve => server.close(resolve)))); }
    }
    throw new Error('Synthetic account ports unavailable');
  }
  await reservePort();
  const service = createAdminService({
    root, gatewayPort: 0, accounts: () => rows, checkAuthorized: () => authorized,
    backendKey: () => backendKey,
    async changeAccounts(action, ids) {
      if (action === 'add') ids.forEach(id => rows.push({ id, port: port + rows.length, enabled: false, environment: { proxyPort: 17901 + rows.length, locale: 'en_US.UTF-8', timezone: 'UTC' } }));
      else if (action === 'enable' && !authorized) return false;
      else rows.filter(row => ids.includes(row.id)).forEach(row => { row.enabled = action === 'enable'; });
      return true;
    },
    async disableAccount(directory, id) { rows.find(row => row.id === id).enabled = false; },
    async purgeAccount(directory, id, detachGroup) {
      const index = rows.findIndex(row => row.id === id);
      assert.ok(index >= 0 && !rows[index].enabled);
      detachGroup();
      await unlink(join(directory, 'admin-keys', id)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      rows.splice(index, 1);
    },
    startChild(id) {
      const child = new EventEmitter();
      const row = rows.find(row => row.id === id);
      const upstream = createServer(async (req, res) => {
        if (req.headers.authorization !== `Bearer ${backendKey}`) {
          res.writeHead(401).end();
          return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        calls.push({ id, path: req.url, body: Buffer.concat(chunks).toString() });
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: options.catalogModel ?? 'fixture-model', secret: syntheticPrivateMarker }, { id: 'invalid\nmodel' }] }));
        } else if (upstreamBehavior.get(id) === 'recovered') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ model: 'fixture-model', status: 'completed', output: [
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '5' }] },
          ] }));
        } else if (options.qualityReply) {
          const response = { model: options.qualityReply, status:'completed', output:[
            {type:'message',role:'assistant',content:[{type:'output_text',text:'21'}]}]};
          res.writeHead(200, {'content-type':'text/event-stream'}).end('data: '+JSON.stringify({type:'response.completed',response})+'\n\n');
        } else if (upstreamBehavior.get(id) === 'interrupted') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: part\n\n');
          await new Promise(resolve => res.once('close', resolve));
        } else if (upstreamBehavior.get(id) === 'overload') {
          res.writeHead(502, { 'content-type': 'application/json', 'retry-after': '368' });
          res.end(JSON.stringify({ error: { code: 'server_is_overloaded', message: syntheticPrivateMarker } }));
        } else if (upstreamBehavior.has(id)) {
          res.writeHead(upstreamBehavior.get(id), { 'retry-after': options.retryAfter ?? '15' }).end(syntheticPrivateMarker);
        } else {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(Buffer.from(sse).subarray(0, 101));
          setImmediate(() => res.end(Buffer.from(sse).subarray(101)));
        }
      });
      upstream.once('error', error => child.emit('error', error));
      upstream.listen(row.port, '127.0.0.1');
      child.kill = () => {
        upstream.close(() => child.emit('exit', 0));
        upstream.closeAllConnections();
      };
      return child;
    },
    openSafari: async () => true,
    ...options.serviceOptions,
  });
  const admin = createAdminServer({ root, service, now: options.now });
  admin.server.listen(0, '127.0.0.1');
  await once(admin.server, 'listening');
  // Register before returning so failed assertions still shut down loopback servers.
  t.after(() => admin.close());
  const origin = new URL(admin.entryUrl).origin;
  const password = (await readFile(join(root, 'admin-password.txt'), 'utf8')).trim();
  function send(path, { method = 'GET', headers = {}, body, base = origin } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(`${base}${path}`, {
        method, headers: {
          ...(body !== undefined && { 'content-type': 'application/json' }),
          ...(method === 'POST' && base === origin && { origin }), ...headers,
        }, signal: AbortSignal.timeout(5000), agent: false,
      }, async res => {
        try {
          const parts = [];
          for await (const part of res) parts.push(part);
          const text = Buffer.concat(parts).toString();
          const json = res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : undefined;
          resolve({ status: res.statusCode, headers: res.headers, json, text });
        } catch (error) { reject(error); }
      });
      req.once('error', reject);
      req.end(body === undefined || typeof body === 'string' ? body : JSON.stringify(body));
    });
  }
  async function login() {
    const res = await send('/api/session', { method: 'POST', body: { password } });
    assert.equal(res.status, 200);
    assert.match(res.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
    const headers = { cookie: res.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': res.json.csrf };
    return {
      headers,
      state: () => send('/api/state', { headers }),
      action: (action, ids = [], model) => send('/api/action', { method: 'POST', headers, body: { action, ids, model } }),
      perform: body => send('/api/action', { method: 'POST', headers, body }),
    };
  }
  return { root, origin, send, login, calls, admin,
    authorize: () => { authorized = true; },
    rejectUpstream: () => upstreamBehavior.set('alpha', 429),
    behavior: (id, behavior) => behavior == null ? upstreamBehavior.delete(id) : upstreamBehavior.set(id, behavior),
  };
}

async function started(t, options = {}) {
  const f = await fixture(t, options);
  const session = await f.login();
  assert.equal((await session.action('add', ['alpha', 'beta'])).status, 200);
  f.authorize();
  assert.equal((await session.action('enable', ['alpha', 'beta'])).status, 200);
  assert.equal((await session.action('start', options.two ? ['alpha', 'beta'] : ['alpha'])).status, 200);
  assert.equal((await session.action('gateway-start')).status, 200);
  const state = (await session.state()).json;
  assert.equal(state.gateway.running, true);
  return { ...f, ...session, base: `http://127.0.0.1:${state.gateway.port}` };
}

test('rejects obsolete links and requires both session factors', async t => {
  const f = await fixture(t);
  assert.equal((await f.send('/api/state')).status, 401);
  const session = await f.login();
  assert.deepEqual((await session.state()).json.accounts, []);
  const replay = await f.send('/api/session', { method: 'POST', body: { entry: 'obsolete' } });
  assert.equal(replay.json.error.code, 'invalid_password');
  const { cookie } = session.headers;
  assert.equal((await f.send('/api/state', { headers: { cookie } })).json.error.code, 'csrf_required');
  assert.equal((await f.send('/api/session', { headers: session.headers })).json.csrf, session.headers['x-csrf-token']);
});

test('fixed password, session recovery, logout revocation and expiry', async t => {
  let now = 0;
  const f = await fixture(t, { now: () => now });
  assert.equal((await stat(join(f.root, 'admin-password.txt'))).mode & 0o777, 0o600);
  assert.equal((await f.send('/api/session', { method: 'POST', body: { password: 'wrong' } })).status, 401);
  const first = await f.login();
  const headers = { cookie: first.headers.cookie, 'x-admin-request': '1' };
  assert.equal((await f.send('/api/session', { headers })).json.csrf, first.headers['x-csrf-token']);
  assert.equal((await f.send('/api/logout', { method: 'POST', headers })).status, 401);
  assert.equal((await f.send('/api/logout', { method: 'POST', headers: first.headers })).status, 200);
  assert.equal((await first.state()).status, 401);
  const next = await f.login();
  assert.equal((await next.state()).status, 200);
  now = 30 * 86400_000;
  assert.equal((await next.state()).status, 401);
});

test('checks exact Host and Origin before exposing or mutating state', async t => {
  const f = await fixture(t);
  const session = await f.login();
  assert.equal((await f.send('/api/state', { headers: { ...session.headers, host: '127.0.0.1:1' } })).status, 403);
  for (const origin of ['https://invalid.example', 'http://127.0.0.1:1', 'null', '']) {
    const result = await f.send('/api/action', { method: 'POST', headers: { ...session.headers, origin }, body: { action: 'add', ids: ['blocked'] } });
    assert.equal(result.status, 403);
  }
  assert.equal((await session.state()).json.accounts.length, 0);
});

test('validates commands and gives a local OAuth instruction without starting anything', async t => {
  const f = await fixture(t);
  const { action, state } = await f.login();
  assert.equal((await action('add', ['../outside'])).status, 400);
  assert.equal((await action('add', ['alpha', 'alpha'])).status, 400);
  assert.equal((await action('login', ['unknown'])).status, 404);
  await action('add', ['alpha']);
  assert.equal((await action('enable', ['alpha'])).status, 409);
  assert.equal((await action('start', ['alpha'])).status, 409);
  assert.match((await action('login', ['alpha'])).json.details.commands[0].command, /pool\/accounts\.mjs.* login alpha$/);
  const account = (await state()).json.accounts[0];
  const { stats, external, usage, removalToken, ...identity } = account;
  assert.match(removalToken, /^[a-f0-9]{64}$/);
  assert.deepEqual(identity, { id: 'alpha', port: account.port, enabled: false, authorized: false, instance: 'stopped', state: 'unauthorized', faults: [] });
  assert.equal(external, false);
  assert.equal(usage, null);
  assert.equal(stats.requests, 0);
  assert.deepEqual(f.calls, []);
});

test('rotates and revokes only the selected account Key with no plaintext at rest or in state', async t => {
  const { root, action, state, send, base, headers } = await started(t);
  const key1 = (await action('key-create', ['alpha'])).json.details.keys[0].key;
  const key2 = (await action('key-create', ['alpha'])).json.details.keys[0].key;
  assert.notEqual(key1, key2);
  const record = join(root, 'admin-keys', 'alpha');
  assert.equal((await stat(record)).mode & 0o777, 0o600);
  assert.match(await readFile(record, 'utf8'), /^[a-f0-9]{64}$/);
  assert.equal((await state()).text.includes(key2), false);
  const models = (key) => send('/v1/models', { base, headers: { authorization: `Bearer ${key}` } });
  assert.equal((await models(key1)).status, 401);
  assert.equal((await models(clientKey('alpha', backendKey))).status, 401);
  assert.equal((await models(headers['x-csrf-token'])).status, 401);
  assert.equal((await models(key2)).status, 200);
  await action('key-revoke', ['alpha']);
  assert.equal((await models(key2)).status, 401);
});

test('keeps model checks read-only and stops managed listeners explicitly', async t => {
  const { action, state, calls } = await started(t);
  const result = await action('test', ['alpha'], 'fixture-model');
  assert.deepEqual(result.json.details.results, [{ id: 'alpha', status: 200, models: ['fixture-model'], modelAvailable: true }]);
  assert.deepEqual(calls.map(c => c.path), ['/v1/models']);
  assert.equal((await action('disable', ['alpha'])).status, 200);
  assert.equal((await state()).json.accounts[0].instance, 'running');
  assert.equal((await action('stop', ['alpha'])).status, 200);
  assert.equal((await state()).json.accounts[0].instance, 'stopped');
  assert.equal((await action('gateway-stop')).json.details.running, false);
});

test('sends an explicit Responses probe once and retains only redacted usage', async t => {
  const { action, state, calls } = await started(t);
  assert.equal((await action('responses-test', ['alpha'])).status, 400);
  assert.equal((await action('responses-test', ['beta'], 'fixture-model')).status, 409);
  const result = await action('responses-test', ['alpha'], 'fixture-model');
  const usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6, cachedTokens: 0 };
  assert.deepEqual(result.json.details, { id: 'alpha', status: 200, completed: true, usage });
  assert.deepEqual(calls.map(({ id, path, body }) => ({ id, path, body: JSON.parse(body) })), [{
    id: 'alpha', path: '/v1/responses', body: { model: 'fixture-model', input: 'Reply with OK.', stream: true, store: false },
  }]);
  const snapshot = await state();
  assert.equal(snapshot.text.includes(syntheticPrivateMarker), false);
  assert.deepEqual(snapshot.json.events.find(event => event.action === 'responses' && event.status === 200).usage, usage);
});

test('returns an upstream 429 without emitting its body, retrying, or switching accounts', async t => {
  const { action, state, calls, rejectUpstream } = await started(t);
  rejectUpstream();
  const result = await action('responses-test', ['alpha'], 'fixture-model');
  assert.deepEqual(result.json.details, { id: 'alpha', status: 429, completed: false });
  assert.deepEqual(calls.map(call => call.id), ['alpha']);
  const snapshot = await state();
  assert.equal(snapshot.text.includes(syntheticPrivateMarker), false);
  assert.equal(snapshot.json.events.find(event => event.action === 'responses').status, 429);
});

test('stream observer skips oversized and broken frames and handles split UTF-8 and CRLF', () => {
  const inspect = inspectResponsesSse();
  const payload = Buffer.from(`data: ${'x'.repeat(66000)}\n\ndata: invalid\n\n${sse}`);
  for (let i = 0; i < payload.length; i += 3) inspect.push(payload.subarray(i, i + 3));
  assert.deepEqual(inspect.result(), { completed: true, usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6, cachedTokens: 0 } });
});

const fixtureOAuth = 'https://auth.openai.com/oauth/authorize?state=synthetic';

test('onboard automatically opens only the validated URL and reports a browser failure', async t => {
  let child;
  const opens = [];
  const outputs = [];
  const f = await fixture(t, { serviceOptions: {
    startLogin(id) {
      outputs.push(id);
      child = new EventEmitter();
      child.stdout = new PassThrough();
      child.kill = () => child.emit('exit', 1);
      queueMicrotask(() => {
        child.stdout.write('https://auth.openai.com.evil.invalid/oauth/authorize\n');
        child.stdout.write('https://auth.openai.com/oauth/authorize?code=never-return\n');
        child.stdout.write(fixtureOAuth.slice(0, 23));
        child.stdout.write(`${fixtureOAuth.slice(23)}\r\n`);
      });
      return child;
    },
    openBrowser: async (_, row, url) => { opens.push(url); throw new Error('Synthetic open failure'); },
  } });
  const { action, perform, state } = await f.login();
  await action('add', ['account-1']);
  assert.equal((await perform({ action: 'onboard', ids: ['a', 'b'] })).status, 400);
  const onboard = await perform({ action: 'onboard', browser: 'chrome' });
  assert.deepEqual(onboard.json.details.logins, [{ id: 'account-2', url: fixtureOAuth, phase: 'running', message:'专属 Chrome 启动失败，请重试。' }]);
  assert.deepEqual(opens, [fixtureOAuth]);
  assert.equal((await perform({ action: 'login-default', ids: ['account-2'], state: 'synthetic' })).status, 200);
  assert.deepEqual(opens, [fixtureOAuth]);
  assert.deepEqual(outputs, ['account-2']);
  assert.equal((await action('onboard', ['account-2'])).json.error.code, 'login_in_progress');
  assert.equal((await action('start', ['account-2'])).json.error.code, 'login_in_progress');
  f.authorize();
  child.emit('exit', 0);
  const snapshot = await state();
  assert.deepEqual(snapshot.json.logins, [{ id: 'account-2', url: null, phase: 'done', message: '手动授权完成，账号已入池。' }]);
  assert.equal(snapshot.json.events[0].action, 'authorized');
  assert.ok(!snapshot.text.includes(fixtureOAuth));
  assert.equal(snapshot.json.accounts[1].enabled, true);
});

test('browser selection and manual callback stay bound to one pending login', async t => {
  const opened = [], writes = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  child.stdin.on('data', data => writes.push(data.toString()));
  const f = await fixture(t, { serviceOptions: {
    startLogin() { queueMicrotask(() => child.stdout.write(fixtureOAuth + '\n')); return child; },
    openSafari(url) { opened.push([url, 'Safari']); return true; },
    openBrowser(_, row, url) { opened.push([url, row.environment.proxyPort]); return { ready:Promise.resolve({opened:true}), closed:Promise.resolve() }; },
  } });
  const { action, perform, state } = await f.login();
  await action('onboard', ['alpha']);
  const callback = 'http://localhost:1455/auth/callback?code=dummy%2Bcode&state=synthetic';
  const send = extra => perform({ action: 'login-callback', ids: ['alpha'], state: 'synthetic', callback, ...extra });
  try {
    assert.deepEqual(opened, [[fixtureOAuth,'Safari']]);
    assert.equal((await send({ action: 'login-private' })).status, 200);
    assert.equal((await send({ action: 'login-default' })).status, 200);
    assert.deepEqual(opened, [[fixtureOAuth,'Safari'], [fixtureOAuth,17901], [fixtureOAuth,'Safari']]);
    assert.equal((await send({ ids: ['other'] })).status, 409);
    assert.equal((await send({ state: 'old' })).status, 409);
    for (const invalid of [callback.replace('localhost', 'example.invalid'), callback.replace('synthetic', 'old'),
      callback + '&state=other', callback + '&code=x', callback + '#private', callback + '&error=denied',
      callback + '\nextra', callback.replace('dummy%2Bcode', ''), fixtureOAuth]) {
      assert.equal((await send({ callback: invalid })).status, 400);
    }
    assert.deepEqual(writes, []);
    const [one,two] = await Promise.all([send({}), send({})]);
    assert.deepEqual([one.status,two.status].sort(), [200,409]);
    assert.deepEqual(writes, [callback + '\n']);
    const waiting = await state();
    assert.equal(waiting.json.logins[0].url, null);
    assert.equal(waiting.json.logins[0].phase, 'running');
    assert.ok(!waiting.text.includes('dummy'));
    f.authorize();
  } finally { child.emit('exit', 0); }
  assert.equal((await state()).json.logins[0].phase, 'done');
  assert.equal((await send({})).status, 409);
});

test('login drains late diagnostics, hides credentials and clears errors on successful retry', async t => {
  let child;
  const f = await fixture(t, { serviceOptions: {
    startLogin() {
      child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      queueMicrotask(() => child.stdout.write(fixtureOAuth + '\n'));
      return child;
    },
    openBrowser: async () => {},
  } });
  const { action, state } = await f.login();
  await action('onboard', ['alpha']);
  child.stdout.write('Paste URL: UMA_OAUTH exchanging\n');
  const waiting = (await state()).json.logins[0];
  assert.equal(waiting.url, null);
  assert.match(waiting.message, /换取凭证/);
  child.emit('exit', 1);
  child.stderr.write('Codex OAuth: stage=token_exchange http=403 code=access_');
  child.stderr.write('denied\nCodex OAuth: stage=callback code=secret_value\n');
  child.stderr.write('raw private error secret_value\n');
  child.emit('close', 1);
  const failed = await state();
  assert.equal(failed.json.logins[0].phase, 'failed');
  assert.match(failed.json.logins[0].message, /403/);
  assert.ok(!failed.text.includes('secret_value'));
  await action('authorize', ['alpha']);
  f.authorize();
  child.emit('close', 0);
  assert.deepEqual((await state()).json.logins, [{ id: 'alpha', phase: 'done', url: null, message: '手动授权完成，账号已入池。' }]);
});

test('onboard records failure without exposing untrusted process output or opening a browser', async t => {
  const opens = [];
  const f = await fixture(t, { serviceOptions: {
    startLogin() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      queueMicrotask(() => {
        child.stdout.write(`${syntheticPrivateMarker}\nhttps://auth.openai.com@invalid.example/oauth/authorize\n`);
        child.emit('exit', 1);
        child.stdout.write(`${fixtureOAuth}\n`);
      });
      return child;
    },
    openBrowser: url => opens.push(url),
  } });
  const { action, state } = await f.login();
  const result = await action('onboard', ['synthetic']);
  assert.deepEqual(result.json.details.logins, [{ id: 'synthetic', url: null, phase: 'failed', message: '授权程序已结束，未取得有效凭证。请在原账号重新授权。' }]);
  assert.deepEqual((await action('authorize', ['synthetic'])).json.details.logins, [{ id: 'synthetic', url: null, phase: 'failed', message: '授权程序已结束，未取得有效凭证。请在原账号重新授权。' }]);
  f.authorize();
  assert.equal((await action('authorize', ['synthetic'])).json.details.alreadyAuthorized, true);
  assert.equal((await state()).json.accounts.length, 1);
  assert.deepEqual(opens, []);
  assert.ok(!(await state()).text.includes(syntheticPrivateMarker));
});

async function issuePoolKey(f) {
  const result = await f.action('key-create', []);
  assert.equal(result.json.details.keys[0].id, 'pool');
  return result.json.details.keys[0].key;
}

const fixtureBody = { model: 'fixture-model', input: 'fixture', stream: true };
function forward(f, key, extra = {}) {
  return f.send('/v1/responses', {
    base: f.base, method: 'POST', body: fixtureBody, headers: { authorization: `Bearer ${key}` }, ...extra,
  });
}

test('dashboard protects history, validates filters and counts a retried model call only once', async t => {
  const f = await started(t, { two: true });
  const query = suffix => f.send('/api/dashboard' + suffix, { headers: f.headers });
  assert.equal((await f.send('/api/dashboard')).status, 401);
  assert.equal((await f.send('/api/dashboard', { headers: { cookie: f.headers.cookie } })).status, 401);
  for (const bad of ['?range=forever', '?grain=minute', '?range=today&range=7d', '?unused=x']) {
    assert.equal((await query(bad)).status, 400);
  }
  assert.equal((await query('')).json.summary.requests, 0);
  await f.perform({ action: 'set-failover', enabled: true });
  f.rejectUpstream();
  assert.equal((await forward(f, await issuePoolKey(f))).text, sse);
  const response = await query('?range=7d&grain=day&model=fixture-model');
  assert.equal(response.status, 200);
  assert.equal(response.json.summary.requests, 1);
  assert.equal(response.json.recent[0].account, 'beta');
  assert.equal(response.json.recent[0].retried, true);
  assert.equal(response.json.summary.totalTokens, 6);
  assert.ok(!response.text.includes(syntheticPrivateMarker));
  assert.equal((await query('?model=other')).json.summary.requests, 0);
});

test('pool retry is off by default and only its Key can be rotated or revoked independently', async t => {
  const f = await started(t, { two: true });
  const key = await issuePoolKey(f);
  const fixed = (await f.action('key-create', ['alpha'])).json.details.keys[0].key;
  f.rejectUpstream();
  assert.equal((await forward(f, key)).status, 429);
  assert.equal((await f.state()).json.failover, false);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha']);
  const replacement = await issuePoolKey(f);
  assert.equal((await forward(f, key)).status, 401);
  assert.equal((await forward(f, replacement)).status, 200);
  assert.deepEqual((await f.state()).json.poolKey, { exists: true });
  await f.action('key-revoke', []);
  assert.equal((await forward(f, replacement)).status, 401);
  assert.equal((await forward(f, fixed)).status, 429);
  assert.deepEqual((await f.state()).json.poolKey, { exists: false });
});

for (const [retryAfter, wait] of [['Tue, 14 Nov 2023 22:15:20 GMT', 120_000], ['invalid', 60_000], ['0', 0]]) {
  test(`fixed account 429 respects cooldown for ${retryAfter}`, async t => {
    const now = 1_700_000_000_000;
    const f = await started(t, { retryAfter, serviceOptions: { now: () => now } });
    const fixed = (await f.action('key-create', ['alpha'])).json.details.keys[0].key;
    f.rejectUpstream();
    assert.equal((await forward(f, fixed)).status, 429);
    assert.equal((await f.state()).json.accounts[0].stats.cooldownUntil, new Date(now + wait).toISOString());
    f.behavior('alpha', null);
    assert.equal((await forward(f, fixed)).status, 200);
    assert.equal((await f.state()).json.accounts[0].state, wait ? 'cooldown' : 'ready');
  });
}

test('before downstream output, an opted-in pool retries 429 once and records stats for both attempts', async t => {
  let now = 1_700_000_000_000;
  const f = await started(t, { two: true, serviceOptions: { now: () => now } });
  const key = await issuePoolKey(f);
  const fixed = (await f.action('key-create', ['alpha'])).json.details.keys[0].key;
  assert.deepEqual((await f.perform({ action: 'set-failover', enabled: true })).json.details, { enabled: true });
  f.rejectUpstream();
  const response = await forward(f, key);
  assert.equal(response.status, 200);
  assert.equal(response.text, sse);
  assert.deepEqual(f.calls.map(({ id, body }) => [id, JSON.parse(body)]), [['alpha', fixtureBody], ['beta', fixtureBody]]);
  const snapshot = (await f.state()).json;
  assert.deepEqual(snapshot.events.find(event => event.action === 'failover'), {
    action: 'failover', at: new Date(now).toISOString(), from: 'alpha', to: 'beta', status: 429,
  });
  const [alpha, beta] = snapshot.accounts;
  assert.equal(alpha.state, 'cooldown');
  assert.deepEqual(alpha.stats, { requests: 1, ok: 0, failed: 1, lastStatus: 429, lastAt: new Date(now).toISOString(),
    inputTokens: 0, outputTokens: 0, cachedTokens: 0, consecutive429: 1,
    cooldownUntil: new Date(now + 15_000).toISOString(), lastError: 'http_429' });
  assert.equal(beta.state, 'ready');
  assert.equal(beta.stats.inputTokens, 4);
  assert.equal(beta.stats.outputTokens, 2);
  assert.equal(beta.stats.cachedTokens, 0);
  assert.equal((await forward(f, fixed)).status, 429);
  assert.equal((await f.state()).json.accounts[0].stats.consecutive429, 2);
  now += 14_999;
  assert.equal((await f.state()).json.accounts[0].state, 'cooldown');
  now += 1;
  assert.equal((await f.state()).json.accounts[0].state, 'recovering');
  f.behavior('alpha', null);
  assert.equal((await forward(f, fixed)).status, 200);
  assert.equal((await f.state()).json.accounts[0].state, 'ready');
  const after = (await f.state()).json.accounts[0].stats;
  assert.deepEqual([after.requests, after.ok, after.failed, after.consecutive429, after.cooldownUntil, after.lastError], [3, 1, 2, 0, null, null]);
});

test('a second eligible failure preserves its response and never schedules a third attempt', async t => {
  const f = await started(t, { two: true });
  await f.perform({ action: 'set-failover', enabled: true });
  f.behavior('alpha', 429);
  f.behavior('beta', 429);
  const result = await forward(f, await issuePoolKey(f));
  assert.equal(result.status, 429);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'beta']);
  assert.equal((await f.state()).json.events.filter(event => event.action === 'failover').length, 1);
});

test('authentication and permission errors never replay a pool request', async t => {
  const f = await started(t, { two: true });
  await f.perform({ action: 'set-failover', enabled: true });
  const key = await issuePoolKey(f);
  for (const status of [401, 403]) {
    f.behavior('alpha', status);
    f.behavior('beta', status);
    const before = f.calls.length;
    assert.equal((await forward(f, key)).status, status);
    assert.equal(f.calls.length, before + 1);
  }
});

test('streaming output is committed on the first account and client cancellation never retries it', async t => {
  const f = await started(t, { two: true });
  await f.perform({ action: 'set-failover', enabled: true });
  f.behavior('alpha', 'interrupted');
  const key = await issuePoolKey(f);
  await new Promise((resolve, reject) => {
    const requestBody = JSON.stringify(fixtureBody);
    const client = request(`${f.base}/v1/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    }, incoming => {
      assert.equal(incoming.statusCode, 200);
      incoming.once('data', chunk => {
        assert.equal(chunk.toString(), 'data: part\n\n');
        incoming.destroy();
        resolve();
      });
    });
    client.once('error', reject);
    client.end(requestBody);
  });
  const stats = (await f.state()).json;
  f.behavior('alpha',null);
  assert.equal((await forward(f, key)).status, 200);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'alpha']);
  assert.equal(stats.events.some(event => event.action === 'failover'), false);
  assert.equal(stats.accounts[0].stats.lastError, 'interrupted');
});

test('follows an instance another process started instead of demanding this console own it', async t => {
  const f = await fixture(t);
  const session = await f.login();
  assert.equal((await session.action('add', ['alpha'])).status, 200);
  f.authorize();
  assert.equal((await session.action('enable', ['alpha'])).status, 200);
  // The resident LoginAgent holds the account port; this console never calls start().
  // Use the port the fixture assigned to this account instead of a shared constant.
  const accountPort = (await session.state()).json.accounts[0].port;
  const resident = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${backendKey}`) return void res.writeHead(401).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'resident-model' }] }));
  });
  resident.listen(accountPort, '127.0.0.1');
  await once(resident, 'listening');
  t.after(() => { resident.close(); resident.closeAllConnections(); });

  const models = await session.action('models', ['alpha']);
  assert.equal(models.status, 200);
  assert.deepEqual(models.json.details.results[0].models, ['resident-model']);
  const account = (await session.state()).json.accounts[0];
  assert.equal(account.external, true);
  assert.equal(account.instance, 'running');
  assert.equal(account.state, 'ready');
  assert.equal((await session.action('stop', ['alpha'])).json.error.code, 'external_instance');
});

test('reads real quota per account and keeps the last good value when upstream fails', async t => {
  let failing = false;
  const reading = { email: 'fixture@example.invalid', planType: 'team', limitReached: false,
    primary: { usedPercent: 0, windowSeconds: 18000, resetAt: null },
    secondary: { usedPercent: 15, windowSeconds: 604800, resetAt: null },
    credits: { hasCredits: false, unlimited: false }, subscription: null, fetchedAt: '2026-12-06T00:00:00.000Z' };
  const f = await fixture(t, { serviceOptions: { readQuota: async () => {
    if (failing) throw Object.assign(new Error('upstream'), { status: 429 });
    return reading;
  } } });
  const session = await f.login();
  assert.equal((await session.action('add', ['alpha'])).status, 200);
  f.authorize();
  assert.equal((await session.action('enable', ['alpha'])).status, 200);

  const ok = await session.action('usage', ['alpha']);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.details.results[0].error, null);
  assert.equal(ok.json.details.results[0].usage.secondary.usedPercent, 15);
  assert.equal((await session.state()).json.accounts[0].usage.planType, 'team');

  failing = true;
  const failed = await session.action('usage', ['alpha']);
  assert.equal(failed.status, 200);
  assert.equal(failed.json.details.results[0].error, '上游 HTTP 429');
  assert.equal(failed.json.details.results[0].usage.secondary.usedPercent, 15);
});

test('the resident probe reads the model body instead of discarding it', async t => {
  const f = await fixture(t);
  const session = await f.login();
  assert.equal((await session.action('add', ['alpha'])).status, 200);
  f.authorize();
  assert.equal((await session.action('enable', ['alpha'])).status, 200);
  const accountPort = (await session.state()).json.accounts[0].port;
  // Delay the body so a premature resume()/destroy() would lose it.
  const resident = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${backendKey}`) return void res.writeHead(401).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    setTimeout(() => res.end(JSON.stringify({ data: [{ id: 'slow-model' }] })), 60);
  });
  resident.listen(accountPort, '127.0.0.1');
  await once(resident, 'listening');
  t.after(() => { resident.close(); resident.closeAllConnections(); });

  const account = (await session.state()).json.accounts[0];
  assert.equal(account.external, true);
  assert.equal(account.state, 'ready');
  assert.deepEqual((await session.action('models', ['alpha'])).json.details.results[0].models, ['slow-model']);
});

test('a foreign listener on the account port is not trusted as the resident instance', async t => {
  const f = await fixture(t);
  const session = await f.login();
  assert.equal((await session.action('add', ['alpha'])).status, 200);
  f.authorize();
  assert.equal((await session.action('enable', ['alpha'])).status, 200);
  const accountPort = (await session.state()).json.accounts[0].port;
  // Answers 401 to everything and accepts any Key: must never be reported as ready.
  const impostor = createServer((req, res) => {
    if (!req.headers.authorization) return void res.writeHead(401).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  impostor.listen(accountPort, '127.0.0.1');
  await once(impostor, 'listening');
  t.after(() => { impostor.close(); impostor.closeAllConnections(); });

  const account = (await session.state()).json.accounts[0];
  assert.equal(account.external, false);
  assert.equal(account.state, 'stopped');
  assert.equal((await session.action('models', ['alpha'])).json.details.results[0].status, 503);
});

test('an empty reading never replaces the last good quota snapshot', async t => {
  let reply = 'good';
  const reading = { email: 'fixture@example.invalid', planType: 'team', limitReached: false,
    primary: { usedPercent: 3, windowSeconds: 18000, resetAt: null },
    secondary: { usedPercent: 40, windowSeconds: 604800, resetAt: null },
    credits: { hasCredits: false, unlimited: false }, subscription: null, fetchedAt: '2026-12-06T00:00:00.000Z' };
  const f = await fixture(t, { serviceOptions: { readQuota: async () => (reply === 'good' ? reading : null) } });
  const session = await f.login();
  assert.equal((await session.action('add', ['alpha'])).status, 200);
  f.authorize();
  assert.equal((await session.action('enable', ['alpha'])).status, 200);

  assert.equal((await session.action('usage', ['alpha'])).json.details.results[0].usage.secondary.usedPercent, 40);
  reply = 'empty';
  const empty = await session.action('usage', ['alpha']);
  assert.equal(empty.json.details.results[0].error, '上游返回了无法解析的内容。');
  assert.equal(empty.json.details.results[0].usage.secondary.usedPercent, 40);
  assert.equal((await session.state()).json.accounts[0].usage.secondary.usedPercent, 40);
});


test('persistent pool key is visible to another service and resident retries only limits', async t => {
  const f = await started(t, { two: true, serviceOptions: { residentPool: true } });
  const manager = createAdminService({ root: f.root });
  t.after(() => manager.close());
  const { keys: [{ key }] } = await manager.action({ action: 'key-create', ids: [] });
  f.rejectUpstream();
  assert.equal((await forward(f, key)).status, 200);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'beta']);
  f.behavior('beta', 403);
  assert.equal((await forward(f, key)).status, 403);
  await manager.action({ action: 'key-revoke', ids: [] });
  assert.equal((await forward(f, key)).status, 401);
});

test('confirmed deletion stops a running account and revokes only its fixed key', async t => {
  const f = await started(t, { two: true });
  const key = await issuePoolKey(f);
  await f.action('key-create', ['beta']);
  assert.equal((await f.action('remove', ['beta'])).status, 409);
  const beta = (await f.state()).json.accounts.find(row => row.id === 'beta');
  assert.equal(beta.instance, 'running');
  const request = { action: 'remove', ids: ['beta'], confirmation: beta.removalToken };
  assert.equal((await f.perform(request)).status, 200);
  const snapshot = (await f.state()).json;
  assert.deepEqual(snapshot.accounts.map(row => row.id), ['alpha']);
  assert.deepEqual(snapshot.keys, []);
  assert.equal((await forward(f, key)).status, 200);
  await f.action('add', ['beta']);
  await f.action('enable', ['beta']);
  assert.equal((await f.perform(request)).json.error.code, 'confirm_again');
  assert.equal((await f.state()).json.accounts.find(row => row.id === 'beta').enabled, true);
});

test('custom groups persist, validate membership, and never change account routing', async t => {
  const f = await fixture(t);
  const { action, perform, state } = await f.login();
  await action('add', ['alpha','beta']);
  const before = (await state()).json.accounts;
  const create = name => perform({ action: 'group-create', name });
  for (const name of ['', '未分组', 'x'.repeat(61)]) assert.equal((await create(name)).status, 400);
  const group = (await create('  项目 A  ')).json.details.groups[0].id;
  assert.equal((await create('项目 a')).status, 400);
  const other = (await create('自定义 / 备用')).json.details.groups[1].id;
  const move = (group, ids) => perform({ action: 'group-move', group, ids });
  assert.equal((await move(group, ['alpha','missing'])).status, 404);
  assert.equal((await move('missing', ['alpha'])).status, 400);
  await move(group, ['alpha','beta']);
  await move(other, ['beta']);
  await perform({ action: 'group-rename', group, name: '我的组' });
  const reopened = createAdminService({ root: f.root, accounts: () => [], gatewayPort: 0 });
  try {
    assert.deepEqual((await reopened.state()).groups, [
      { id: group, name: '我的组', members: ['alpha'] },
      { id: other, name: '自定义 / 备用', members: ['beta'] },
    ]);
  } finally { await reopened.close(); }
  await perform({ action: 'group-delete', group });
  await move('', ['beta']);
  const after = (await state()).json;
  assert.deepEqual(after.accounts, before);
  assert.deepEqual(after.groups[0].members, []);
  await move(other, ['alpha']);
  assert.equal((await perform({ action: 'remove', ids: ['alpha'], confirmation: before[0].removalToken })).status, 200);
  assert.deepEqual((await state()).json.groups[0].members, []);
});


test('normal restart keeps the active callback alive and rejects new actions until login exits', async t => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  const signals = [];
  child.kill = signal => { signals.push(signal); child.emit('exit', 143); };
  const f = await fixture(t, { serviceOptions: {
    startLogin() {
      queueMicrotask(() => child.stdout.write(fixtureOAuth + '\n'));
      return child;
    },
    openBrowser: async () => {},
  } });
  const { action, state } = await f.login();
  assert.equal((await action('onboard', ['alpha'])).status, 200);
  const stopped = f.admin.close();
  try {
    assert.equal(f.admin.close(), stopped);
    assert.equal((await state()).json.logins[0].phase, 'running');
    assert.equal((await action('onboard', ['beta'])).status, 503);
    assert.deepEqual(signals, []);
    f.authorize();
  } finally {
    child.emit('exit', 0);
    await stopped;
  }
  assert.equal(f.admin.server.listening, false);
});

test('deletion cancels only the selected login and waits for exit before unregistering', async t => {
  const signals = [];
  const f = await fixture(t, { serviceOptions: {
    startLogin() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.kill = signal => {
        signals.push(signal);
        setTimeout(() => child.emit('exit', 143), 30);
        return true;
      };
      queueMicrotask(() => child.stdout.write(fixtureOAuth + '\n'));
      return child;
    },
    openBrowser: async () => {},
  } });
  const { action, perform, state } = await f.login();
  await action('add', ['alpha', 'beta']);
  await action('authorize', ['alpha']);
  const [alpha, beta] = (await state()).json.accounts;
  assert.equal((await perform({ action: 'remove', ids: ['beta'], confirmation: beta.removalToken })).status, 200);
  assert.deepEqual(signals, []);
  assert.equal((await perform({ action: 'remove', ids: ['alpha'], confirmation: alpha.removalToken })).status, 200);
  assert.deepEqual(signals, ['SIGTERM']);
  const result = (await state()).json;
  assert.deepEqual(result.accounts, []);
  assert.deepEqual(result.logins, []);
});

test('resident deletion waits for external release and exposes progress', async t => {
  const f = await fixture(t);
  const { action, perform, state } = await f.login();
  await action('add', ['alpha']);
  f.authorize();
  await action('enable', ['alpha']);
  const row = (await state()).json.accounts[0];
  const resident = createServer((req, res) => res.writeHead(401).end());
  resident.listen(row.port, '127.0.0.1');
  await once(resident, 'listening');
  t.after(() => resident.close());
  const pending = perform({ action: 'remove', ids: ['alpha'], confirmation: row.removalToken });
  let current;
  for (let i = 0; i < 30; i++) {
    current = (await state()).json.accounts[0];
    if (current?.removing && !current.enabled) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  resident.close();
  assert.equal((await pending).status, 200);
  assert.equal(current.enabled, false);
  assert.match(current.removing, /停止/);
  assert.deepEqual((await state()).json.accounts, []);
});

test('failed cleanup keeps the disabled row available for retry', async t => {
  const f = await fixture(t, { serviceOptions: { purgeAccount() { throw new Error('private path'); } } });
  const { action, perform, state } = await f.login();
  await action('add', ['alpha']);
  f.authorize();
  await action('enable', ['alpha']);
  const row = (await state()).json.accounts[0];
  const result = await perform({ action: 'remove', ids: ['alpha'], confirmation: row.removalToken });
  assert.equal(result.json.error.code, 'remove_failed');
  assert.doesNotMatch(result.text, /private path/);
  const after = (await state()).json.accounts[0];
  assert.equal(after.enabled, false);
  assert.equal(after.removing, undefined);
});

test('a separate management service sees the resident model cooldown, switch outcome and recovery', async t => {
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const f = await started(t, { two: true, serviceOptions: { residentPool: true, now } });
  const rows = (await f.state()).json.accounts.map(({ id, port, enabled }) => ({ id, port, enabled }));
  const consoleService = createAdminService({
    root: f.root, gatewayPort: Number(new URL(f.base).port), accounts: () => rows,
    checkAuthorized: () => true, now,
  });
  t.after(() => consoleService.close());
  const key = await issuePoolKey(f);
  f.behavior('alpha', 'overload');
  assert.equal((await forward(f, key)).text, sse);
  const state = await consoleService.state();
  assert.equal(state.failover, true);
  assert.equal(state.accounts[0].state, 'partial');
  const [fault] = state.accounts[0].faults;
  assert.equal(fault.model, fixtureBody.model);
  assert.equal(fault.until, clock + 368000);
  assert.equal(fault.alternate, 'beta');
  assert.equal(fault.outcome, 'success');
  assert.ok(!JSON.stringify(state).includes(syntheticPrivateMarker));
  f.behavior('alpha', null);
  assert.equal((await forward(f, key)).text, sse);
  assert.equal(f.calls.at(-1).id, 'beta');
  clock += 368000;
  assert.equal((await forward(f, key)).text, sse);
  assert.equal(f.calls.at(-1).id, 'beta');
  const fixed=(await f.action('key-create',['alpha'])).json.details.keys[0].key;
  assert.equal((await forward(f,fixed)).text,sse);
  assert.equal(f.calls.at(-1).id,'alpha');
  assert.deepEqual((await consoleService.state()).accounts[0].faults, []);
});

test('the console distinguishes a past overload, a live probe and an unavailable model', () => {
  const fault = { reason: 'overload', message: '上游过载', until: 100 };
  assert.equal(faultSummary(fault, 99), '上游过载');
  assert.equal(faultSummary(fault, 100), '上次过载，待请求确认');
  assert.equal(faultSummary({ ...fault, probing: true }, 101), '正在确认恢复');
  assert.match(faultSummary({ reason: 'model', until: 100 }, 101), /换用其他模型/);
  assert.equal(faultSummary({ reason: 'quota', message: '额度耗尽', until: 200 }, 101), '额度耗尽');
});

test('manual recovery can restore a cooling model only after a valid answer from the same account', async t => {
  const f = await started(t, { two: true, serviceOptions: { now: () => 1000 } });
  const fixed = (await f.action('key-create', ['alpha'])).json.details.keys[0].key;
  f.behavior('alpha', 'overload');
  assert.equal((await forward(f, fixed)).status, 502);
  const recover = () => f.action('recover-model', ['alpha'], fixtureBody.model);
  f.behavior('alpha', null); // A generic HTTP 200 stream is insufficient.
  assert.equal((await recover()).status, 409);
  assert.equal((await f.state()).json.accounts[0].faults[0].until, 369000);
  f.behavior('alpha', 'recovered');
  assert.equal((await recover()).json.details.restored, true);
  assert.deepEqual((await f.state()).json.accounts[0].faults, []);
  assert.deepEqual(f.calls.filter(c => c.path === '/v1/responses').map(c => c.id), ['alpha', 'alpha', 'alpha']);
});

test('manual model recovery respects trial slots and only clears a confirmed success', async t => {
  let clock = new Date(2026, 11, 8, 18, 0).getTime();
  const f = await started(t, { serviceOptions: { now: () => clock } });
  const key = await issuePoolKey(f);
  f.behavior('alpha', 'overload');
  assert.equal((await forward(f, key)).status, 502);
  const rule = { color: 'green', enabled: true, priority: 'trial', limit: 5 };
  const tag = (await f.perform({ action: 'tag-create', name: '试用', rule })).json.details.tags[0].id;
  await f.perform({ action: 'tag-move', tag, ids: ['alpha'] });
  const recover = () => f.action('recover-model', ['alpha'], fixtureBody.model);
  assert.equal((await recover()).status, 409);
  const row = (await f.state()).json.accounts[0];
  assert.equal(row.faults[0].reason, 'overload');
  assert.equal(row.recoveryLimit.until, new Date(2026, 11, 8, 19, 12).getTime());
  f.behavior('alpha', 'recovered');
  const before = f.calls.length;
  assert.equal((await recover()).status, 409);
  assert.equal(f.calls.length, before);
  clock = row.recoveryLimit.until;
  assert.equal((await recover()).json.details.restored, true);
  assert.deepEqual((await f.state()).json.accounts[0].faults, []);
});

test('manual tags validate and persist rules through the existing management action', async t => {
  const f = await fixture(t);
  const { perform, state } = await f.login();
  const rule = { color: 'green', enabled: true, priority: 'trial', limit: 4 };
  const create = patch => perform({ action: 'tag-create', name: '试用', rule: { ...rule, ...patch } });
  for (const patch of [{limit:null}, {limit:0}, {limit:1.5}, {priority:'other'}, {enabled:'yes'}, {color:'invalid'}]) {
    assert.equal((await create(patch)).status, 400);
  }
  const tag = (await create({})).json.details.tags[0].id;
  assert.deepEqual((await state()).json.tags[0].rule, rule);
  const paused = { ...rule, enabled:false };
  await perform({ action:'tag-rename', tag, name:'等待', rule:paused });
  assert.deepEqual((await state()).json.tags[0].rule, paused);
});

test('groups and tags can share names, move independently and survive deletion of the other', async t => {
  const f = await fixture(t);
  const { action, perform, state } = await f.login();
  await action('add',['alpha','beta']);
  const name = '同名';
  const rule = {color:'green',enabled:false,priority:'normal',limit:null};
  const group = (await perform({action:'group-create',name})).json.details.groups[0].id;
  const tag = (await perform({action:'tag-create',name,rule})).json.details.tags[0].id;
  await perform({action:'group-move',group,ids:['alpha','beta']});
  await perform({action:'tag-move',tag,ids:['alpha']});
  const first = (await state()).json;
  assert.deepEqual(first.groups,[{id:group,name,members:['alpha','beta']}]);
  assert.deepEqual(first.tags,[{id:tag,name,rule,members:['alpha']}]);
  await perform({action:'group-move',group:'',ids:['alpha']});
  assert.deepEqual((await state()).json.tags,first.tags);
  await perform({action:'tag-delete',tag});
  assert.deepEqual((await state()).json.groups,[{id:group,name,members:['beta']}]);
  assert.deepEqual((await state()).json.tags,[]);
});

test('pool samples in background, warns without rotation, switches once before depletion and stays after refill', async t => {
  let clock = Date.now(), used = 80;
  const resetAt = new Date(clock + 3600000).toISOString();
  const reads = [];
  const f = await started(t, {two:true, serviceOptions:{
    now:()=>clock,
    readQuota:async (_,id,options)=>{
      assert.equal(options.usageOnly,true);
      reads.push(id);
      return {primary:{usedPercent:id==='alpha'?used:10,resetAt}};
    }
  }});
  const key = await issuePoolKey(f);
  const send = async () => assert.equal((await forward(f,key)).text,sse);
  await send(); await send();
  assert.equal((await f.state()).json.accounts[0].usage.primary.usedPercent,80);
  assert.equal(reads.length,2);
  clock += 30000; used=99;
  await send(); await send();
  clock += 30000; used=0;
  await send(); await send();
  assert.equal(reads.length,6);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','alpha','alpha','beta','beta','beta']);
});

test('manual quota and model discovery leave an authorized disabled account stopped', async t => {
  let reads = 0;
  const f = await fixture(t, {serviceOptions: {readQuota: async () => {
    reads++;
    return {planType:'team', primary:{usedPercent:17}};
  }}});
  const session = await f.login();
  await session.action('add', ['alpha']);
  const run = action => session.action(action, ['alpha']);
  assert.match((await run('usage')).json.details.results[0].error, /授权/);
  assert.equal((await run('models')).status, 409);
  assert.equal(reads, 0);
  f.authorize();
  assert.equal((await run('usage')).json.details.results[0].usage.primary.usedPercent, 17);
  assert.equal(reads, 1);
  assert.deepEqual((await run('models')).json.details.results[0].models, ['fixture-model']);
  assert.deepEqual(f.calls.map(c => c.path), ['/v1/models']);
  const row = (await session.state()).json.accounts[0];
  assert.equal(row.enabled, false);
  assert.equal(row.instance, 'stopped');
  assert.equal((await run('start')).status, 409);
});

test('image-only catalog sends neither question and releases the temporary instance', async t => {
  const f = await fixture(t, {catalogModel:'gpt-image-2'});
  const session = await f.login();
  await session.action('add', ['alpha']);
  f.authorize();
  const result = await session.action('quality-test', ['alpha']);
  assert.equal(result.json.error.code, 'quality_model_unavailable');
  assert.deepEqual(f.calls.map(c => c.path), ['/v1/models']);
  const row = (await session.state()).json.accounts[0];
  assert.equal(row.enabled, false);
  assert.equal(row.instance, 'stopped');
});

test('quality requests use only 6.2 Sol, and rejected runs preserve prior results', async t => {
  for (const [catalogModel, qualityReply, count] of [
    ['gpt-6.1-sol','gpt-6.1-sol',0], ['gpt-6-luna','gpt-6-luna',0],
    ['gpt-6.2-sol','gpt-6-luna',1], ['gpt-6.2-sol','gpt-6.2-sol',2]
  ]) {
    const f = await fixture(t, {catalogModel, qualityReply});
    const session = await f.login();
    await session.action('add',['alpha']);
    f.authorize();
    const dir = join(f.root,'accounts','alpha');
    await mkdir(dir,{recursive:true,mode:0o700});
    const previous = JSON.stringify({at:1,model:'gpt-6.1-sol',grade:'通过'});
    for (const kind of ['status','result']) await writeFile(join(dir,'quality-'+kind+'.json'),previous);
    const outcome = await session.action('quality-test',['alpha']);
    const sent = f.calls.filter(c=>c.path==='/v1/responses');
    assert.deepEqual(sent.map(c=>JSON.parse(c.body).model),Array(count).fill('gpt-6.2-sol'));
    if (count===2) {
      assert.equal(outcome.json.details.grade,'通过');
      assert.equal(outcome.json.details.model,'gpt-6.2-sol');
    } else {
      assert.equal(outcome.status,count===0 ? 409 : 502);
      for (const kind of ['status','result']) assert.equal(await readFile(join(dir,'quality-'+kind+'.json'),'utf8'),previous);
    }
    const row=(await session.state()).json.accounts[0];
    assert.equal(row.enabled,false);
    assert.equal(row.instance,'stopped');
  }
});

test('Sub2API import and preview are disabled before registering accounts', async t => {
  const f = await fixture(t);
  const { perform, state } = await f.login();
  for (const action of ['workspace-list', 'import-sub2api']) {
    const response = await perform({ action, account: { platform: 'openai' } });
    assert.equal(response.status, 410);
    assert.equal(response.json.error.code, 'import_disabled');
  }
  assert.equal((await state()).json.accounts.length, 0);
});
