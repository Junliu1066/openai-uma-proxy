import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { routingIdentity } from '../pool/accounts.mjs';
import { clientKey, inspectResponsesSse } from '../pool/gateway.mjs';
import { createHealth } from '../pool/health.mjs';
import { createAdminServer } from './server.mjs';
import { createAdminService } from './service.mjs';
import { faultSummary } from './web/dashboard.js';

const backendKey = 'f'.repeat(64);
const syntheticPrivateMarker = 'synthetic-private-marker';
const sse = 'event: response.completed\r\ndata: {"type":"response.completed",\r\ndata: "response":{"id":"resp_fixture","status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"合成内容 synthetic-private-marker"}]}],"usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6,"input_tokens_details":{"cached_tokens":0}}}}\r\n\r\n';

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'uma-admin-test-'));
  const rows = [];
  const calls = [];
  const authorized = new Set();
  async function authorize(ids = rows.map(row => row.id)) {
    for (const id of ids) {
      assert.ok(rows.some(row => row.id === id));
      const auth = join(root, 'accounts', id, 'auth');
      await mkdir(auth, { recursive: true, mode: 0o700 });
      const workspace = `workspace-${id}`;
      const claims = { sub: `subject-${id}`, 'https://api.openai.com/auth': {
        chatgpt_user_id: `user-${id}`, chatgpt_account_id: workspace, chatgpt_plan_type: 'team',
      } };
      await writeFile(join(auth, 'fixture.json'), JSON.stringify({
        type: 'codex', account_id: workspace, plan_type: 'team', refresh_token: `fixture-${id}`,
        access_token: `fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.invalid`,
      }), { mode: 0o600, flag: 'wx' });
      authorized.add(id);
    }
  }
  let port;
  const upstreamBehavior = new Map();
  let admin;
  t.after(async () => {
    await admin?.close();
    await rm(root, { recursive: true, force: true });
  });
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
    root, gatewayPort: 0, accounts: () => rows, checkAuthorized: id => authorized.has(id),
    readQuota: async () => ({ planType: 'team', primary: { usedPercent: 10 } }),
    backendKey: () => backendKey,
    async changeAccounts(action, ids) {
      if (action === 'add') ids.forEach(id => rows.push({ id, port: port + rows.length, enabled: false, environment: { proxyPort: 17901 + rows.length, locale: 'en_US.UTF-8', timezone: 'UTC' } }));
      else if (action === 'enable' && ids.some(id => !authorized.has(id))) return false;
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
          const model = options.recoveredModel ?? 'fixture-model';
          res.end(JSON.stringify({ model, status: 'completed', output: [
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '5' }] },
          ] }));
        } else if (options.qualityReply) {
          const response = { model: options.qualityReply, status:'completed', output:[
            {type:'message',role:'assistant',content:[{type:'output_text',text:options.qualityText ?? '21'}]}]};
          res.writeHead(200, {'content-type':'text/event-stream'}).end('data: '+JSON.stringify({type:'response.completed',response})+'\n\n');
        } else if (upstreamBehavior.get(id) === 'interrupted') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: part\n\n');
          await new Promise(resolve => res.once('close', resolve));
        } else if (upstreamBehavior.get(id) === 'overload') {
          res.writeHead(502, { 'content-type': 'application/json', 'retry-after': '368' });
          res.end(JSON.stringify({ error: { code: 'server_is_overloaded', message: syntheticPrivateMarker } }));
        } else if (upstreamBehavior.has(id)) {
          const status = upstreamBehavior.get(id);
          if (status === 429 && options.onceLimited) upstreamBehavior.delete(id);
          res.writeHead(status, { 'retry-after': options.retryAfter ?? '15' }).end(syntheticPrivateMarker);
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
    openDefaultBrowser: async () => true,
    ...options.serviceOptions,
  });
  admin = createAdminServer({ root, service, now: options.now });
  admin.server.listen(0, '127.0.0.1');
  await once(admin.server, 'listening');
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
    const versions = new Map();
    return {
      headers,
      state: () => send('/api/state', { headers }),
      async action(action, ids = [], model) {
        const key = ids[0] ?? '';
        const mutatesKey = ['key-create', 'key-revoke'].includes(action);
        const result = await send('/api/action', { method: 'POST', headers, body: { action, ids, model,
          ...(mutatesKey && { expectedVersion: versions.get(key) ?? null }) } });
        if (mutatesKey && result.status === 200) versions.set(key, result.json.details.keys?.[0]?.version ?? null);
        return result;
      },
      perform: body => send('/api/action', { method: 'POST', headers, body }),
    };
  }
  return { root, origin, send, login, calls, admin, service,
    authorize,
    rejectUpstream: () => upstreamBehavior.set('alpha', 429),
    behavior: (id, behavior) => behavior == null ? upstreamBehavior.delete(id) : upstreamBehavior.set(id, behavior),
  };
}

async function started(t, options = {}) {
  const f = await fixture(t, options);
  const session = await f.login();
  assert.equal((await session.action('add', ['alpha', 'beta'])).status, 200);
  await f.authorize();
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

test('two stale browser actions cannot replace or revoke a key without its version', async t => {
  const f = await started(t);
  for (const ids of [[], ['alpha']]) {
    const create = () => f.perform({ action: 'key-create', ids });
    const both = await Promise.all([create(), create()]);
    assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
    const issued = both.find(r => r.status === 200).json.details.keys[0];
    assert.equal((await create()).json.error.code, 'key_changed');
    assert.equal((await f.perform({ action: 'key-revoke', ids })).status, 409);
    assert.equal((await f.perform({ action: 'key-view', ids, expectedVersion: issued.version })).json.details.key, issued.key);
    assert.equal((await f.perform({ action: 'key-revoke', ids, expectedVersion: issued.version })).status, 200);
  }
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
  await f.authorize(['account-2']);
  child.emit('exit', 0);
  const snapshot = await state();
  assert.equal(snapshot.json.accounts[0].authorized, false);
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
    openDefaultBrowser(url) { opened.push([url, 'default']); return true; },
    openBrowser(_, row, url) { opened.push([url, row.environment.proxyPort]); return { ready:Promise.resolve({opened:true}), closed:Promise.resolve() }; },
  } });
  const { action, perform, state } = await f.login();
  await action('onboard', ['alpha']);
  const callback = 'http://localhost:1455/auth/callback?code=dummy%2Bcode&state=synthetic';
  const send = extra => perform({ action: 'login-callback', ids: ['alpha'], state: 'synthetic', callback, ...extra });
  try {
    assert.deepEqual(opened, [[fixtureOAuth,'default']]);
    assert.equal((await send({ action: 'login-private' })).status, 200);
    assert.equal((await send({ action: 'login-default' })).status, 200);
    assert.deepEqual(opened, [[fixtureOAuth,'default'], [fixtureOAuth,17901], [fixtureOAuth,'default']]);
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
    await f.authorize();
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
  await f.authorize();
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
  await f.authorize();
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
  f.behavior('alpha', 'overload');
  assert.equal((await forward(f, await issuePoolKey(f))).text, sse);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'beta']);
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
  f.behavior('alpha', 'overload');
  assert.equal((await forward(f, key)).status, 502);
  assert.equal((await f.state()).json.failover, false);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha']);
  const replacement = await issuePoolKey(f);
  assert.equal((await forward(f, key)).status, 401);
  assert.equal((await forward(f, replacement)).status, 200);
  assert.deepEqual((await f.state()).json.poolKey, { exists: true });
  await f.action('key-revoke', []);
  assert.equal((await forward(f, replacement)).status, 401);
  f.rejectUpstream();
  const otherModel = { ...fixtureBody, model: 'other-model' };
  assert.equal((await forward(f, fixed, { body: otherModel })).status, 429);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'beta', 'alpha']);
  assert.deepEqual((await f.state()).json.poolKey, { exists: false });
});

for (const [retryAfter, wait] of [['Tue, 14 Nov 2023 22:15:20 GMT', 120_000], ['invalid', 60_000], ['0', 0]]) {
  test(`fixed account 429 respects cooldown for ${retryAfter}`, async t => {
    let now = 1_700_000_000_000;
    const f = await started(t, { retryAfter, serviceOptions: { now: () => now } });
    const fixed = (await f.action('key-create', ['alpha'])).json.details.keys[0].key;
    f.rejectUpstream();
    assert.equal((await forward(f, fixed)).status, 429);
    assert.equal((await f.state()).json.accounts[0].stats.cooldownUntil, new Date(now + wait).toISOString());
    f.behavior('alpha', null);
    if (wait) {
      now += wait - 1;
      assert.equal((await f.state()).json.accounts[0].state, 'cooldown');
      assert.equal((await forward(f, fixed)).status, 429);
      assert.equal(f.calls.length, 1);
      now++;
    }
    assert.equal((await f.state()).json.accounts[0].state, 'recovering');
    assert.equal((await forward(f, fixed)).status, 200);
    assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'alpha']);
    assert.equal((await f.state()).json.accounts[0].state, 'ready');
  });
}

test('before downstream output, a short 429 retries once on the same account and counts both attempts', async t => {
  const f = await started(t, { two: true, retryAfter: '1', onceLimited: true });
  await f.perform({ action: 'set-failover', enabled: true });
  f.rejectUpstream();
  const key = await issuePoolKey(f);
  const start = performance.now();
  assert.equal((await forward(f, key)).text, sse);
  assert.ok(performance.now() - start >= 1000);
  assert.deepEqual(f.calls.map(({ id, body }) => [id, JSON.parse(body)]), [['alpha', fixtureBody], ['alpha', fixtureBody]]);
  const snapshot = (await f.state()).json;
  assert.equal(snapshot.events.some(event => event.action === 'failover'), false);
  const [alpha, beta] = snapshot.accounts;
  assert.deepEqual([alpha.stats.requests, alpha.stats.failed, alpha.stats.ok, alpha.stats.consecutive429], [2, 1, 1, 0]);
  assert.equal(alpha.state, 'ready');
  assert.equal(beta.stats.requests, 0);
});

test('a long 429 keeps both pool and fixed requests paused until a confirmed trial', async t => {
  let now = 1_700_000_000_000;
  const f = await started(t, { two: true, serviceOptions: { now: () => now } });
  const key = await issuePoolKey(f);
  const fixed = (await f.action('key-create', ['alpha'])).json.details.keys[0].key;
  assert.deepEqual((await f.perform({ action: 'set-failover', enabled: true })).json.details, { enabled: true });
  f.rejectUpstream();
  const limited = await forward(f, key);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '15');
  assert.equal((await forward(f, fixed)).status, 429);
  assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
  const snapshot = (await f.state()).json;
  assert.equal(snapshot.events.some(event => event.action === 'failover'), false);
  assert.equal(snapshot.accounts[1].stats.requests, 0);
  const [alpha] = snapshot.accounts;
  assert.equal(alpha.state, 'cooldown');
  assert.deepEqual(alpha.stats, { requests: 1, ok: 0, failed: 1, lastStatus: 429, lastAt: new Date(now).toISOString(),
    inputTokens: 0, outputTokens: 0, cachedTokens: 0, consecutive429: 1,
    cooldownUntil: new Date(now + 15_000).toISOString(), lastError: 'http_429' });
  now += 15_000;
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

test('an explicit overload before output switches once and records both accounts', async t => {
  const now = 1_700_000_000_000;
  const f = await started(t, { two: true, serviceOptions: { now: () => now } });
  const key = await issuePoolKey(f);
  await f.perform({ action: 'set-failover', enabled: true });
  f.behavior('alpha', 'overload');
  const response = await forward(f, key);
  assert.equal(response.status, 200);
  assert.equal(response.text, sse);
  assert.deepEqual(f.calls.map(({ id, body }) => [id, JSON.parse(body)]), [['alpha', fixtureBody], ['beta', fixtureBody]]);
  const snapshot = (await f.state()).json;
  assert.deepEqual(snapshot.events.find(event => event.action === 'failover'), {
    action: 'failover', at: new Date(now).toISOString(), from: 'alpha', to: 'beta', status: 502,
  });
  const [alpha, beta] = snapshot.accounts;
  assert.equal(alpha.state, 'partial');
  assert.equal(alpha.faults[0].until, now + 368_000);
  assert.deepEqual(alpha.stats, { requests: 1, ok: 0, failed: 1, lastStatus: 502, lastAt: new Date(now).toISOString(),
    inputTokens: 0, outputTokens: 0, cachedTokens: 0, consecutive429: 0,
    cooldownUntil: null, lastError: 'http_502' });
  assert.equal(beta.state, 'ready');
  assert.equal(beta.stats.inputTokens, 4);
  assert.equal(beta.stats.outputTokens, 2);
  assert.equal(beta.stats.cachedTokens, 0);
  assert.deepEqual([beta.stats.requests, beta.stats.ok, beta.stats.failed], [1, 1, 0]);
});

test('a second eligible failure preserves its response and never schedules a third attempt', async t => {
  const f = await started(t, { two: true });
  await f.perform({ action: 'set-failover', enabled: true });
  f.behavior('alpha', 'overload');
  f.behavior('beta', 429);
  const result = await forward(f, await issuePoolKey(f));
  assert.equal(result.status, 429);
  assert.equal(result.text, syntheticPrivateMarker);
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
  await f.authorize();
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

test('duplicate quota reads share one failure without unlocking mutations or caching failures', async t => {
  let calls = 0;
  const f = await fixture(t, { serviceOptions: { readQuota: async () => {
    if (++calls === 1) throw Object.assign(new Error('upstream'), {status:429});
    return {primary:{usedPercent:12}};
  } } });
  const run = action => f.service.action({action, ids:['alpha']});
  await run('add');
  await f.authorize();
  const first = run('usage');
  const second = run('usage');
  assert.throws(() => run('disable'), /相关账号操作/);
  assert.throws(() => f.service.action({action:'usage', ids:['alpha','beta']}), /相关账号操作/);
  assert.throws(() => f.service.action({action:'usage', ids:['alpha'], model:42}), /相关账号操作/);
  const results = await Promise.all([first,second]);
  assert.deepEqual(results[0],results[1]);
  assert.equal(results[0].results[0].issue,'cooldown');
  assert.equal(calls,1);
  assert.equal((await run('usage')).results[0].error,null);
  assert.equal(calls,2);
});

test('quota refresh waits for model recovery even when recovery fails, sharing only the quota result', async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  let calls = 0;
  const f = await started(t, {serviceOptions:{readQuota:async () => {
    calls++;
    entered.resolve();
    await gate.promise;
    return {primary:{usedPercent:15}};
  }}});
  const run = action => f.service.action({action,ids:['alpha']});
  const recovery = f.service.action({action:'recover-model',ids:['alpha'],model:'fixture-model'});
  const rejected = assert.rejects(recovery, {code:'recovery_failed'});
  try {
    const first = run('usage'), second = run('usage');
    assert.throws(() => f.service.action({action:'gateway-stop',ids:[]}), {code:'testing'});
    await rejected;
    await entered.promise;
    assert.throws(() => run('disable'), {code:'testing'});
    gate.resolve();
    const [a,b] = await Promise.all([first,second]);
    assert.equal(a.results[0].usage.primary.usedPercent,15);
    assert.deepEqual(a,b);
    assert.equal(calls,1);
  } finally { gate.resolve(); await rejected; }
});

test('HTTP refresh during three simultaneous model checks reads all three accounts once', async t => {
  const ids = ['alpha','beta','gamma'];
  const gate = Promise.withResolvers(), allEntered = Promise.withResolvers();
  const calls = [];
  let checking = false, entered = 0;
  const f = await fixture(t, {serviceOptions:{
    async checkAuthorized() {
      if (checking) {
        if (++entered === ids.length) allEntered.resolve();
        await gate.promise;
      }
      return true;
    },
    async readQuota(_, id) {
      calls.push(id);
      return {primary:{usedPercent:12}};
    },
  }});
  const session = await f.login();
  await session.action('add',ids);
  await f.authorize();
  await session.action('enable',ids);
  checking = true;
  const checks = ids.map(id => session.action('recover-model',[id],'fixture-model'));
  await allEntered.promise;
  const registered = Promise.withResolvers();
  const action = f.service.action.bind(f.service);
  let requests = 0;
  f.service.action = input => {
    try { return action(input); }
    finally { if (input.action === 'usage' && ++requests === ids.length) registered.resolve(); }
  };
  const refreshes = ids.map(id => session.action('usage',[id]));
  try { await registered.promise; assert.equal(calls.length,0); }
  finally { checking = false; gate.resolve(); }
  await Promise.all(checks);
  const results = await Promise.all(refreshes);
  assert.deepEqual(results.map(r => r.status),[200,200,200]);
  assert.deepEqual(results.map(r => r.json.details.results[0].id),ids);
  assert.deepEqual(calls.sort(),ids);
});

test('quota refresh behind a batch reads only the requested account', async t => {
  const f = await started(t);
  const batch = f.service.action({action:'usage',ids:['alpha','beta']});
  const single = f.service.action({action:'usage',ids:['beta']});
  assert.deepEqual((await batch).results.map(r => r.id), ['alpha','beta']);
  assert.deepEqual((await single).results.map(r => r.id), ['beta']);
});

test('a queued quota refresh cannot cross an authorization change', async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const f = await started(t, {serviceOptions:{readQuota:async (_,id) => {
    if (id === 'alpha') { entered.resolve(); await gate.promise; }
    return {primary:{usedPercent:10}};
  }}});
  const batch = f.service.action({action:'usage',ids:['alpha','beta']});
  await entered.promise;
  const single = f.service.action({action:'usage',ids:['alpha']});
  try { await unlink(join(f.root,'accounts','alpha','auth','fixture.json')); }
  finally { gate.resolve(); }
  await assert.rejects(single,{code:'identity_changed'});
  assert.equal((await batch).results[0].usage,null);
});

// Regression: resident sampling wins publication while the account page is reading.
for (const outcome of ['fresh', 'conflict again', '429', 'incomplete hold']) {
  test(`quota publication race automatically rechecks once: ${outcome}`, async t => {
    const { quotaAvailability } = await import('../pool/quota-availability.mjs');
    let clock = Date.now(), calls = 0;
    const sample = usedPercent => ({primary:{usedPercent}});
    const f = await started(t, { serviceOptions: { now: () => clock, readQuota: async (root,id) => {
      calls++;
      if (calls === 2 && outcome === '429') throw Object.assign(new Error(), {status:429});
      if (calls === 1 || outcome === 'conflict again') {
        const newer = outcome === 'incomplete hold' ? {...sample(100), secondary:{usedPercent:5}} : sample(40);
        const owner = routingIdentity(root,id);
        assert.ok(owner);
        assert.equal(quotaAvailability(root).record(id,owner,newer,++clock,++clock),true);
        clock++;
      }
      return sample(calls === 1 ? 10 : 41);
    } }});
    const result = (await f.action('usage',['alpha'])).json.details.results[0];
    assert.equal(calls,2);
    if (outcome === 'fresh') {
      assert.equal(result.error,null);
      assert.equal(result.usage.primary.usedPercent,41);
      assert.equal((await f.state()).json.accounts[0].usage.primary.usedPercent,41);
    } else {
      assert.equal(result.usage,null);
      assert.equal(result.issue,outcome === '429' ? 'cooldown' : 'error');
      if (outcome === '429') assert.match(result.error,/429/);
      if (outcome === 'incomplete hold') {
        assert.equal(quotaAvailability(f.root).snapshot().get('alpha').get(routingIdentity(f.root,'alpha')),true);
      }
    }
  });
}

test('invalidation during automatic quota recheck prevents another upstream call', async t => {
  const { createQuotaReader } = await import('./quota-reader.mjs');
  const f = await started(t);
  let calls = 0, rejected = false;
  const reader = createQuotaReader({root:f.root, now:Date.now, checkAuthorized:()=>true,
    readQuota:async () => { calls++; return {primary:{usedPercent:10}}; },
    availability:{record(id) {
      rejected = true;
      queueMicrotask(() => reader.invalidate(id));
      return false;
    }}});
  const result = await reader.usage({id:'alpha',environment:true,enabled:true});
  assert.ok(rejected);
  assert.equal(calls,1);
  assert.equal(result.usage,null);
  assert.equal(result.issue,'error');
});

test('background forecast cannot supersede a pending manual quota read', async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const f = await started(t, {serviceOptions:{readQuota:async (_,id,{usageOnly}) => {
    if (!usageOnly) { entered.resolve(); await gate.promise; }
    return {primary:{usedPercent:usageOnly ? 20 : 21}};
  }}});
  const key = await issuePoolKey(f);
  const manual = f.action('usage',['alpha']);
  await entered.promise;
  try { await forward(f,key); } finally { gate.resolve(); }
  const result = (await manual).json.details.results[0];
  assert.equal(result.error,null);
  assert.equal(result.usage.primary.usedPercent,21);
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
  await f.authorize();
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
  await f.authorize();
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
  await f.authorize();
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
  await f.authorize();
  assert.equal((await session.action('enable', ['alpha'])).status, 200);

  assert.equal((await session.action('usage', ['alpha'])).json.details.results[0].usage.secondary.usedPercent, 40);
  reply = 'empty';
  const empty = await session.action('usage', ['alpha']);
  assert.equal(empty.json.details.results[0].error, '上游返回了无法解析的内容。');
  assert.equal(empty.json.details.results[0].usage.secondary.usedPercent, 40);
  assert.equal((await session.state()).json.accounts[0].usage.secondary.usedPercent, 40);
});


test('persistent pool key is visible to another service and resident retries a short limit but not 403', async t => {
  const f = await started(t, { two: true, retryAfter: '1', onceLimited: true, serviceOptions: { residentPool: true } });
  const manager = createAdminService({ root: f.root });
  t.after(() => manager.close());
  const { keys: [{ key }] } = await manager.action({ action: 'key-create', ids: [] });
  f.rejectUpstream();
  assert.equal((await forward(f, key)).status, 200);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'alpha']);
  f.behavior('alpha', 403);
  assert.equal((await forward(f, key)).status, 403);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'alpha', 'alpha']);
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
    await f.authorize();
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
  await f.authorize();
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
  await f.authorize();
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
    checkAuthorized: () => true, readQuota: async () => null, now,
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
  const fixed=(await f.action('key-create',['alpha'])).json.details.keys[0].key;
  clock += 367999;
  const blocked = await forward(f, fixed);
  assert.equal(blocked.status, 503);
  assert.equal(blocked.json.error.code, 'account_unavailable');
  assert.equal(f.calls.at(-1).id, 'beta');
  clock++;
  assert.equal((await forward(f, key)).text, sse);
  assert.equal(f.calls.at(-1).id, 'beta');
  assert.equal((await consoleService.state()).accounts[0].state, 'recovering');
  f.behavior('alpha', 'recovered');
  const recovery = await consoleService.action({ action: 'recover-model', ids: ['alpha'], model: fixtureBody.model });
  assert.equal(recovery.restored, true);
  assert.equal(f.calls.at(-1).id, 'alpha');
  f.behavior('alpha', null);
  assert.equal((await forward(f,fixed)).text,sse);
  assert.equal(f.calls.at(-1).id,'alpha');
  assert.deepEqual((await consoleService.state()).accounts[0].faults, []);
});

async function healthFixture(t, options = {}) {
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const f = await started(t, { ...options, serviceOptions: { now } });
  const health = createHealth({ root: f.root, now });
  const account = async () => {
    const res = await f.state();
    assert.equal(res.status, 200);
    return res.json.accounts.find(row => row.id === 'alpha');
  };
  return { root: f.root, health, now, advance: ms => { clock += ms; }, account, calls: f.calls };
}

test('the console keeps an in-flight rate response in cooldown at and beyond its deadline', async t => {
  const f = await healthFixture(t);
  const rate = { reason: 'rate', until: f.now() + 1000 };
  const finish = f.health.beginLimit('alpha', fixtureBody.model, rate);
  assert.equal(typeof finish, 'function');
  let committed;
  try {
    f.advance(999);
    assert.equal((await f.account()).state, 'cooldown');
    f.advance(1);
    for (const advance of [0, 1]) {
      f.advance(advance);
      assert.equal(f.health.trialAccounts().has('alpha'), false);
      const row = await f.account();
      assert.equal(row.faults.find(fault => fault.reason === 'rate').pending, true);
      assert.equal(row.state, 'cooldown');
      assert.equal(row.stats.cooldownUntil, null);
    }
  } finally {
    committed = finish();
  }
  assert.ok(committed);
  assert.equal(f.health.trialAccounts().has('alpha'), true);
  assert.equal((await f.account()).state, 'recovering');
});

for (const reverse of [false, true]) {
  test(`the console uses the latest account deadline with ${reverse ? 'longer' : 'shorter'} fault recorded first`, async t => {
    const f = await healthFixture(t);
    const latest = f.now() + 60_000;
    const faults = [{ reason: 'connection', until: f.now() + 1000 }, { reason: 'rate', until: latest }];
    for (const fault of reverse ? faults.reverse() : faults) assert.equal(f.health.recordFailure('alpha', fixtureBody.model, fault), true);
    // A longer model-specific fault must not become the account deadline.
    assert.equal(f.health.recordFailure('alpha', fixtureBody.model, { reason: 'overload', until: latest + 60_000 }), true);
    const row = await f.account();
    assert.equal(row.state, 'cooldown');
    assert.equal(row.stats.cooldownUntil, new Date(latest).toISOString());
  });
}

test('the console does not promise a cooldown deadline with an indefinite account hold', async t => {
  const f = await healthFixture(t);
  assert.equal(f.health.recordFailure('alpha', fixtureBody.model, { reason: 'rate', until: f.now() + 60_000 }), true);
  assert.equal(f.health.recordFailure('alpha', fixtureBody.model, { reason: 'quota', until: null }), true);
  const row = await f.account();
  assert.equal(row.state, 'cooldown');
  assert.equal(row.stats.cooldownUntil, null);
});

test('the console keeps elapsed authorization expired until the same identity rotates its token', async t => {
  const f = await healthFixture(t);
  const owner = routingIdentity(f.root, 'alpha');
  assert.ok(owner);
  assert.equal(f.health.recordFailure('alpha', fixtureBody.model, { reason: 'auth', until: f.now() + 1000 }), true);
  f.advance(1000);
  assert.equal(f.health.beginProbe('alpha', fixtureBody.model), null);
  assert.equal((await f.account()).state, 'expired');

  const path = join(f.root, 'accounts', 'alpha', 'auth', 'fixture.json');
  const record = JSON.parse(await readFile(path, 'utf8'));
  record.access_token = record.access_token.replace(/\.invalid$/, '.rotated');
  await writeFile(path, JSON.stringify(record));
  assert.equal(routingIdentity(f.root, 'alpha'), owner);
  const row = await f.account();
  assert.equal(row.state, 'recovering');
  assert.ok(row.faults.some(fault => fault.reason === 'auth'));
  assert.ok(!JSON.stringify(row).includes(record.access_token));
  const probe = f.health.beginProbe('alpha', fixtureBody.model);
  assert.equal(typeof probe, 'function');
  probe(null, false);
});

test('manual recovery through the management endpoint restores only a renewed credential with a verified answer', async t => {
  const model = 'gpt-6.2-sol';
  const f = await started(t, { recoveredModel: model });
  const health = createHealth({ root: f.root });
  const owner = routingIdentity(f.root, 'alpha');
  health.recordFailure('alpha', model, { reason: 'auth' });
  const recover = () => f.action('recover-model', ['alpha'], model);
  assert.equal((await recover()).status, 409);
  const file = join(f.root, 'accounts', 'alpha', 'auth', 'fixture.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  const [prefix, encoded] = data.access_token.split('.');
  const claims = JSON.parse(Buffer.from(encoded, 'base64url'));
  const rotate = exp => writeFile(file, JSON.stringify({ ...data,
    access_token: `${prefix}.${Buffer.from(JSON.stringify({ ...claims, exp })).toString('base64url')}.new` }));
  await rotate(1);
  assert.equal((await recover()).status, 409);
  assert.equal(f.calls.length, 0);
  await rotate(4102444800);
  assert.equal(routingIdentity(f.root, 'alpha'), owner);
  f.behavior('alpha', 'recovered');
  assert.equal((await recover()).json.details.restored, true);
  assert.equal(f.calls.length, 1);
  assert.deepEqual((await f.state()).json.accounts[0].faults, []);
  assert.equal((await recover()).status, 409);
  assert.equal(f.calls.length, 1);
});

test('a shared rate is shown on other running accounts and deletion never clears it', async t => {
  const f = await started(t, { two: true });
  const health = createHealth({ root: f.root });
  health.recordFailure('alpha', fixtureBody.model, { reason: 'rate', until: Date.now() + 300000 });
  const state = (await f.state()).json;
  assert.equal(state.accounts[1].state, 'cooldown');
  assert.deepEqual(state.accounts[1].faults, []);
  assert.deepEqual(state.domainLimit.accounts, ['alpha']);
  const deleted = await f.perform({ action: 'remove', ids: ['alpha'], confirmation: state.accounts[0].removalToken });
  assert.equal(deleted.json.error.code, 'unresolved_limit');
  assert.equal((await f.state()).json.accounts[0].enabled, true);
  assert.equal(health.snapshot()[0].reason, 'rate');
});

test('an unrelated rate cannot authorize a missing-model recovery preview', async t => {
  const f = await healthFixture(t);
  const model = fixtureBody.model;
  assert.ok(f.health.recordFailure('alpha', model, { reason: 'model', detail: 'model_not_found' }));
  assert.ok(f.health.recordFailure('alpha', model, { reason: 'rate', until: f.now() + 1000 }));
  f.advance(60_000);
  const before = f.calls.length;
  assert.equal(f.health.beginProbe('alpha', model, { missing: true, requireModelFault: true }), null);
  assert.ok((await f.account()).recoveryLimit?.message);
  assert.equal(f.calls.length, before);
});

test('the console shows the other account’s rate hold on an overdue model recovery', async t => {
  const f = await healthFixture(t, { two: true });
  const model = fixtureBody.model;
  assert.equal(f.health.recordFailure('alpha', model, { reason: 'overload', until: f.now() + 1000 }), true);
  assert.equal(f.health.recordFailure('beta', model, { reason: 'rate', until: f.now() + 2000 }), true);
  const before = f.calls.length;
  f.advance(1000);
  const active = await f.account();
  f.advance(1000);
  const unconfirmed = await f.account();
  assert.equal(f.calls.length, before);
  assert.ok(active.recoveryLimit?.message, 'an active rate hold blocks model recovery');
  assert.ok(unconfirmed.recoveryLimit?.message, 'an elapsed rate hold still needs confirmation on its own account');
});

test('connection-only recovery preview respects a peer rate without probing', async t => {
  const f = await healthFixture(t, { two: true });
  const now = f.now();
  f.health.recordFailure('alpha', null, { reason: 'connection', until: now });
  f.health.recordFailure('beta', null, { reason: 'rate', until: now });
  const before = f.calls.length;
  assert.match((await f.account()).recoveryLimit.message, /共享限流/);
  assert.equal(f.calls.length, before);
});

test('the console distinguishes a past overload, a live probe and an unavailable model', () => {
  const fault = { reason: 'overload', message: '上游过载', until: 100 };
  assert.equal(faultSummary(fault, 99), '上游过载');
  assert.equal(faultSummary(fault, 100), '上次过载，待请求确认');
  assert.equal(faultSummary({ ...fault, probing: true }, 101), '正在确认恢复');
  assert.match(faultSummary({ reason: 'model', until: 100 }, 101), /换用其他模型/);
  assert.equal(faultSummary({ reason: 'quota', message: '额度耗尽', until: 200 }, 101), '额度耗尽');
});

test('resident recovery handles an idle account without a page, a task or a manual test', async t => {
  let clock = 1_700_000_000_000;
  let tick;
  const now = () => clock;
  const f = await started(t, { recoveredModel: 'gpt-6.2-sol', serviceOptions: {
    residentPool: true, now,
    recoverySchedule(callback) { tick = callback; },
  } });
  const health = createHealth({ root: f.root, now });
  health.recordFailure('alpha', null, { reason: 'connection' });
  clock += 60_000;
  assert.equal(typeof tick, 'function');
  await tick();
  assert.equal(f.calls.length, 0, 'no paid probes by default');
  const { recoveryBudget } = await import('../pool/recovery-budget.mjs');
  const budget = recoveryBudget(f.root, now);
  budget.setEnabled(true);
  f.behavior('alpha', 'recovered');
  await tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].id, 'alpha');
  assert.deepEqual(JSON.parse(f.calls[0].body), {
    model: 'gpt-6.2-sol', input: 'What is 2 plus 3? Reply with only the digit.',
    stream: false, store: false, max_output_tokens: 64,
  });
  assert.equal(budget.status().lastDay, 1);
  assert.deepEqual(health.snapshot(), []);
  assert.equal((await f.state()).json.accounts[0].state, 'ready');
  await tick();
  assert.equal(f.calls.length, 1);
});

test('resident rechecks an expired quota hold without a task and waits for official proof', async t => {
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const reads = [];
  const response = Promise.withResolvers();
  const f = await started(t, { serviceOptions: {
    residentPool: true, now,
    async readQuota(_root, id, { usageOnly }) {
      reads.push([id, usageOnly]);
      return response.promise;
    },
  } });
  const { quotaAvailability } = await import('../pool/quota-availability.mjs');
  const store = quotaAvailability(f.root);
  const window = (usedPercent, reset) => ({
    primary: { usedPercent, resetAt: new Date(reset).toISOString(), windowSeconds: 18000 },
  });
  const owner = routingIdentity(f.root, 'alpha');
  for (const id of ['alpha', 'beta']) {
    const sample = window(100, clock + 60_000);
    assert.equal(store.record(id, routingIdentity(f.root, id), sample, clock, clock), true);
  }
  f.service.refreshResetQuotas();
  assert.deepEqual(reads, []);
  clock += 60_000;
  f.service.refreshResetQuotas();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 1);
  f.service.refreshResetQuotas();
  assert.deepEqual(reads, [['alpha', true]], 'skip both an in-flight read and a stopped account');
  assert.equal(store.snapshot().get('alpha').get(owner), true);
  response.resolve(window(5, clock + 18_000_000));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.snapshot().get('alpha').get(owner), false);
  assert.equal(f.calls.length, 0, 'a quota check never generates text');
  await f.service.finishLogins();
  f.service.refreshResetQuotas();
  assert.equal(reads.length, 1);
});

test('idle resident refresh updates a separately opened console without a second quota request', async t => {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const reads = [];
  const quota = (usedPercent, until) => ({ primary: { windowSeconds: 18000, usedPercent, resetAt: new Date(until).toISOString() } });
  const f = await started(t, { serviceOptions: { residentPool: true, now,
    readQuota: async (_, id, options) => { reads.push([id, options.usageOnly]); return quota(12, clock + 18_000_000); } } });
  const accounts = (await f.state()).json.accounts.filter(row => row.id === 'alpha').map(row => ({
    id: row.id, port: row.port, enabled: true, environment: { proxyPort: 17901, locale: 'en_US.UTF-8', timezone: 'UTC' },
  }));
  const make = () => createAdminService({ root: f.root, gatewayPort: Number(new URL(f.base).port), accounts: () => accounts,
    now, checkAuthorized: () => true, readQuota: async (_, id, options) => {
      reads.push([id, options.usageOnly]); return quota(100, clock + 60_000);
    } });
  const consoleService = make(); t.after(consoleService.close);
  const old = (await consoleService.action({ action: 'usage', ids: ['alpha'] })).results[0];
  assert.equal(old.usage.primary.usedPercent, 100);
  assert.equal((await f.state()).json.accounts[0].state, 'cooldown');
  clock += 61_000;
  f.service.refreshResetQuotas();
  await new Promise(resolve => setImmediate(resolve));
  const reopened = make(); t.after(reopened.close);
  const current = (await f.state()).json.accounts[0];
  for (const client of [consoleService, reopened]) {
    const state = await client.state();
    assert.equal(state.gateway.external, true);
    const row = state.accounts[0];
    assert.equal(row.state, 'ready');
    assert.equal(row.usage.primary.usedPercent, 12);
    assert.equal(row.usageVersion, current.usageVersion);
    assert.notEqual(row.usageVersion, old.usageVersion);
    assert.equal(row.usageAt, clock);
  }
  assert.deepEqual(reads, [['alpha', false], ['alpha', true]]);
  assert.equal(f.calls.length, 0);
});

test('manual recovery can restore a cooling model only after a valid answer from the same account', async t => {
  let clock = 1000;
  const f = await started(t, { two: true, serviceOptions: { now: () => clock } });
  const fixed = (await f.action('key-create', ['alpha'])).json.details.keys[0].key;
  f.behavior('alpha', 'overload');
  assert.equal((await forward(f, fixed)).status, 502);
  const recover = () => f.action('recover-model', ['alpha'], fixtureBody.model);
  assert.equal((await recover()).status, 409);
  assert.equal(f.calls.length, 1);
  clock = 369000;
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
  clock += 368000;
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
  await f.authorize();
  assert.equal((await run('usage')).json.details.results[0].usage.primary.usedPercent, 17);
  assert.equal(reads, 1);
  assert.deepEqual((await run('models')).json.details.results[0].models, ['fixture-model']);
  assert.deepEqual(f.calls.map(c => c.path), ['/v1/models']);
  const row = (await session.state()).json.accounts[0];
  assert.equal(row.enabled, false);
  assert.equal(row.instance, 'stopped');
  assert.equal((await run('start')).status, 409);
});

test('explicit benchmark opt-in waits for the tagged Team directory, charges one attempt, and stops when paused', async t => {
  const model = 'gpt-6.2-sol';
  let tick, clock = 1_800_000_000_000;
  const f = await started(t, { catalogModel: model, qualityReply: model, serviceOptions: {
    benchmarkEnabled: true, now: () => clock, scheduleBenchmark(callback) { tick = callback; },
  } });
  await tick();
  assert.equal(f.calls.length, 0);
  const rule = { color: 'blue', priority: 'normal', enabled: true, limit: 1 };
  const tag = (await f.perform({ action: 'tag-create', name: '降智', rule })).json.details.tags[0].id;
  await f.perform({ action: 'tag-move', tag, ids: ['alpha'] });
  await tick();
  assert.deepEqual(f.calls.map(c => c.path), ['/v1/models', '/v1/responses']);
  assert.equal(JSON.parse(f.calls[1].body).model, model);
  clock += 3600001;
  await tick();
  assert.equal(f.calls.length, 2, 'tag limit applies to automatic questions');
  await f.perform({ action: 'tag-rename', tag, name: '降智', rule: { ...rule, enabled: false, limit: null } });
  await tick();
  assert.equal(f.calls.length, 2, 'no paid checks on a paused tag');
});

test('image-only catalog sends neither question and releases the temporary instance', async t => {
  const f = await fixture(t, {catalogModel:'gpt-image-2'});
  const session = await f.login();
  await session.action('add', ['alpha']);
  await f.authorize();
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
    await f.authorize();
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

test('Team Fast action updates only verified Team requests and preserves explicit tiers and numeric text', async t => {
  const f = await started(t, { two: true });
  const betaAuth = join(f.root, 'accounts', 'beta', 'auth', 'fixture.json');
  const record = JSON.parse(await readFile(betaAuth, 'utf8'));
  const [header, claims, signature] = record.access_token.split('.');
  const jwt = JSON.parse(Buffer.from(claims, 'base64url'));
  jwt['https://api.openai.com/auth'].chatgpt_plan_type = 'plus';
  record.access_token = [header, Buffer.from(JSON.stringify(jwt)).toString('base64url'), signature].join('.');
  record.plan_type = 'plus';
  await writeFile(betaAuth, JSON.stringify(record));
  const set = { action: 'set-team-fast', enabled: true };
  assert.equal((await f.send('/api/action', { method: 'POST', body: set })).status, 401);
  assert.equal((await f.perform({ ...set, ids: ['beta'] })).status, 400);
  assert.deepEqual((await f.perform(set)).json.details, { enabled: true, configured: 1 });
  const body = '{"model":"fixture-model","input":"测试","number":9007199254740993}';
  const forward = async (id, payload) => {
    const key = (await f.action('key-create', [id])).json.details.keys[0].key;
    assert.equal((await f.send('/v1/responses', { base: f.base, method: 'POST', headers: { authorization: `Bearer ${key}` }, body: payload })).status, 200);
    return f.calls.at(-1).body;
  };
  assert.equal(await forward('alpha', body), body.slice(0, -1) + ',"service_tier":"priority"}');
  assert.equal(await forward('beta', body), body);
  const explicit = body.slice(0, -1) + ',"service_tier":"default"}';
  assert.equal(await forward('alpha', explicit), explicit);
  await f.perform({ ...set, enabled: false });
  assert.equal(await forward('alpha', body), body);
});

test('旧质量记录不展示答案；损坏的状态只隔离对应账号，不能解除旧限制', async t => {
  const model = 'gpt-6.2-sol';
  const f = await started(t, { two: true, catalogModel: model, qualityReply: model });
  const key = await issuePoolKey(f);
  const account = join(f.root, 'accounts', 'alpha');
  const file = join(account, 'quality-status.json');
  const until = Date.now() + 60_000;
  const alpha = async () => {
    const response = await f.state();
    assert.equal(response.status, 200);
    const [first, second] = response.json.accounts;
    assert.equal(second.state, 'ready');
    assert.equal(second.qualityError, undefined);
    return first;
  };
  const onlyBeta = async () => {
    assert.equal((await forward(f, key)).status, 200);
    assert.equal(f.calls.at(-1).id, 'beta');
  };
  await writeFile(file, JSON.stringify({ grade: '未通过', until }));
  await writeFile(join(account, 'quality-result.json'), '{}');
  const old = await alpha();
  assert.equal(old.state, 'cooldown');
  assert.match(old.qualityError, /详情/);
  assert.equal(old.qualityResult, undefined);
  await onlyBeta();
  assert.equal((await f.action('quality-test', ['alpha'])).status, 200);
  const assessed = await alpha();
  assert.equal(assessed.state, 'cooldown');
  assert.equal(assessed.quality.until, until);
  assert.equal(assessed.qualityResult.first.text, '21');
  await onlyBeta();
  const record = join(account, 'auth', 'fixture.json');
  const original = JSON.parse(await readFile(record, 'utf8'));
  const parts = original.access_token.split('.');
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  claims.sub = 'other-fixture-user';
  parts[1] = Buffer.from(JSON.stringify(claims)).toString('base64url');
  await writeFile(record, JSON.stringify({ ...original, access_token: parts.join('.') }));
  const changed = await alpha();
  assert.equal(changed.state, 'cooldown');
  assert.equal(changed.qualityResult, undefined);
  assert.equal((await f.action('quality-test', ['alpha'])).status, 200);
  assert.equal((await alpha()).quality.until, until);
  await onlyBeta();
  await writeFile(file, JSON.stringify({ grade: '未通过', until: 1 }));
  const expired = await alpha();
  assert.equal(expired.state, 'ready');
  assert.equal(expired.qualityError, undefined);
  for (const data of ['{', { grade: '未通过', until, owner: 'invalid' }, { grade: '未通过', model: {} },
    { grade: '通过', until, legacyHold: 'invalid' }]) {
    await writeFile(file, typeof data === 'string' ? data : JSON.stringify(data));
    const damaged = await alpha();
    assert.equal(damaged.state, 'unknown');
    assert.match(damaged.qualityError, /质量状态/);
    await onlyBeta();
  }
  assert.equal((await f.action('disable', ['beta'])).status, 200);
  assert.equal((await forward(f, key)).status, 503);
});

test('manual assessment uses the selected gateway account; a wrong answer records no quarantine', async t => {
  const f = await started(t, { two: true, catalogModel: 'gpt-6.2-sol', qualityReply: 'gpt-6.2-sol', qualityText: '19' });
  await mkdir(join(f.root, 'accounts', 'alpha'), { recursive: true, mode: 0o700 });
  const r = await f.action('quality-test', ['alpha']);
  assert.equal(r.status, 200);
  assert.equal(r.json.details.grade, '未通过');
  assert.equal(Object.hasOwn(r.json.details, 'until'), false);
  assert.deepEqual(f.calls.filter(c => c.path === '/v1/responses').map(c => [c.id, JSON.parse(c.body).max_output_tokens]), [['alpha', 8192], ['alpha', 8192]]);
  const alpha = (await f.state()).json.accounts.find(row => row.id === 'alpha');
  assert.equal(alpha.state, 'ready');
  assert.equal(alpha.stats.requests, 3); // gateway catalog + two fixed-account generations
  assert.deepEqual(alpha.faults, []);
  await f.action('gateway-stop');
  const before = f.calls.length;
  assert.equal((await f.action('quality-test', ['alpha'])).status, 409);
  assert.equal(f.calls.length, before);
});
