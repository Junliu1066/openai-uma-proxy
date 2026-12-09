import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHealth, failureOf } from './health.mjs';
import { clientKey, gateway } from './gateway.mjs';

const keyA = 'a'.repeat(64), keyB = 'b'.repeat(64);
const betaId = `2${'b'.repeat(63)}`;
const responseBody = '{"model":"fixture","prompt_cache_key":"cache-a","stream":true}';
const sse = 'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens_details":{"cached_tokens":1280}}}}\n\n';

async function backend(handler) {
  // The listeners stay bound, so a parallel test cannot claim the selected port.
  for (let port = 18700; port < 18720; port++) {
    const server = createServer(handler);
    server.listen(port, '127.0.0.1');
    try { await once(server, 'listening'); return server; }
    catch (e) { if (e.code !== 'EADDRINUSE') throw e; }
  }
  throw new Error('fixture ports are occupied');
}

async function fixture(t, options = {}) {
  const { reply, successBody=sse, ...gatewayOptions } = options;
  const calls = [];
  let status = 200;
  const results = [];
  const handler = id => async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    calls.push({ id, path: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    if (reply) return reply(res, id);
    const code = id === 'alpha' ? status : 200;
    res.writeHead(code, { 'content-type': code === 200 ? 'text/event-stream' : 'application/json', 'retry-after': '30' });
    res.end(code === 200 ? successBody : '{"error":{"code":"quota"}}');
  };
  const a = await backend(handler('alpha'));
  const b = await backend(handler(betaId));
  const rows = [{ id: 'alpha', port: a.address().port, enabled: true }, { id: betaId, port: b.address().port, enabled: true }];
  const proxy = gateway({ accounts: () => rows, backendKey: id => id === 'alpha' ? keyA : keyB, onResult: r => results.push(r), ...gatewayOptions });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => Promise.all([proxy, a, b].map(s => new Promise(resolve => { s.close(resolve); s.closeAllConnections(); }))));
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const send = (options = {}) => fetch(`${base}${options.path ?? '/v1/responses'}`, {
    method: options.method ?? 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${options.key ?? clientKey('alpha', keyA)}`, ...options.headers },
    body: options.method === 'GET' ? undefined : options.body ?? responseBody,
    signal: AbortSignal.timeout(4000),
  });
  return { calls, results, rows, send, close:()=>new Promise(resolve=>{proxy.close(resolve);proxy.closeAllConnections();}), status: code => { status = code; } };
}

const pooled = { poolAuthorize: key => key === 'pool', allowFailover: status => status === 429 };

test('invalid local key explains the entry mismatch before touching the pool', async t => {
  const f = await fixture(t, pooled);
  const res = await f.send({ key: 'wrong-key' });
  assert.equal(res.status, 401);
  const { error } = await res.json();
  assert.equal(error.code, 'invalid_key');
  assert.match(error.message, /API 地址/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.results.length, 0);
});

test('header timeout closes the backend without replaying the generation', { timeout: 5000 }, async t => {
  const records = [];
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  const f = await fixture(t, { ...pooled, allowFailover: () => true, responseHeaderTimeoutMs: 120,
    onRequest: row => records.push(row), reply: res => res.once('close', closed) });
  const res = await f.send({ key: 'pool' });
  assert.equal(res.status, 504);
  assert.equal((await res.json()).error.code, 'upstream_header_timeout');
  await disconnected;
  assert.equal(f.calls.length, 1);
  assert.deepEqual(records.map(r => [r.errorType, r.retried]), [['upstream_header_timeout', false]]);
});

test('prompt headers allow slow SSE and forward reasoning and tool input byte-for-byte', async t => {
  const f = await fixture(t, { responseHeaderTimeoutMs: 120, reply(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    setTimeout(() => res.end(sse), 250);
  } });
  const body = '{ "reasoning":{"effort":"high"},"input":[{"type":"function_call_output","call_id":"one","output":"结果"}],"meta":9007199254740993 }';
  const res = await f.send({ body });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), sse);
  assert.equal(f.calls[0].body, body);
});

test('UMA affinity keeps the account and cache key across steps, including failover', async t => {
  const f = await fixture(t, pooled);
  const send = async (session, step) => {
    const res = await f.send({ key: 'pool', path: '/v1/chat/completions',
      headers: { 'x-session-affinity': session, 'x-client-request-id': String(step) },
      body: `{"step":${step},"id":9007199254740993}` });
    assert.equal(res.status, 200);
    await res.text();
  };
  await send('one', 1);
  f.rows[0].enabled=false;
  await send('two', 2);
  f.rows[0].enabled=true;
  await send('one', 3);
  f.status(429);
  await send('one', 4);
  f.status(200);
  await send('one', 5);
  assert.deepEqual(f.calls.map(c => c.id), ['alpha', betaId, 'alpha', 'alpha', betaId, betaId]);
  const keys = f.calls.map(c => JSON.parse(c.body).prompt_cache_key);
  assert.match(keys[0], /^[a-f0-9]{64}$/);
  assert.notEqual(keys[1], keys[0]);
  assert.ok(keys.slice(2).every(key => key === keys[0]));
  assert.ok(f.calls.every(c => c.body.includes('9007199254740993')));
});

test('explicit cache keys survive unchanged and disabled accounts lose affinity', async t => {
  const f = await fixture(t, pooled);
  for (const enabled of [true, true, false, true]) {
    f.rows[0].enabled = enabled;
    await (await f.send({ key: 'pool' })).text();
  }
  assert.deepEqual(f.calls.map(c => c.id), ['alpha', 'alpha', betaId, betaId]);
  assert.ok(f.calls.every(c => c.body === responseBody));
});

test('request ID alone does not bind unrelated conversations', async t => {
  const f = await fixture(t, pooled);
  for (let i = 0; i < 2; i++) {
    f.rows[0].enabled=i===0;
    await (await f.send({ key: 'pool', headers: { 'x-client-request-id': 'same', 'x-codex-turn-state':'opaque' }, body: '{}' })).text();
  }
  assert.deepEqual(f.calls.map(c => c.id), ['alpha', betaId]);
  assert.ok(f.calls.every(c => c.body === '{}'));
});

test('forwards the original Responses body and SSE only to the bound account', async t => {
  const f = await fixture(t);
  const res = await f.send();
  assert.equal(res.status, 200);
  assert.equal(await res.text(), sse);
  assert.deepEqual(f.calls, [{ id: 'alpha', path: '/v1/responses', auth: `Bearer ${keyA}`, body: responseBody }]);
  assert.deepEqual(f.results, [{ id: 'alpha', status: 200 }]);
});

test('returns 429 with Retry-After without forwarding to another eligible account', async t => {
  const f = await fixture(t);
  f.status(429);
  const res = await f.send();
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '30');
  assert.deepEqual(await res.json(), { error: { code: 'quota' } });
  assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
});

test('with switching off, preserve quota rejection and retry header', async t => {
  const body = '{"error":{"type":"usage_limit_reached","message":"quota exhausted"}}';
  const f = await fixture(t, { ...pooled, allowFailover: () => false, observeUsage: true, reply(res) {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3609' });
    res.write(body.slice(0, 24));
    res.end(body.slice(24));
  } });
  const res = await f.send({ key: 'pool' });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '3609');
  assert.equal(await res.text(), body);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha']);
  assert.deepEqual(f.results.map(r => [r.id, r.status, r.retryAfter]), [['alpha', 429, '3609']]);
});

test('disabling a member immediately denies new requests without affecting the other member', async t => {
  const f = await fixture(t);
  f.rows[0].enabled = false;
  assert.equal((await f.send()).status, 401);
  const res = await f.send({ key: clientKey(betaId, keyB), path: '/v1/models', method: 'GET' });
  assert.equal(res.status, 200);
  await res.text();
  assert.deepEqual(f.calls.map(c => c.id), [betaId]);
});

test('rejects mismatched keys, missing membership, foreign browser origins and management routes', async t => {
  const f = await fixture(t);
  assert.equal((await f.send({ key: clientKey('alpha', keyB) })).status, 401);
  assert.equal((await f.send({ key: clientKey('other', keyA) })).status, 401);
  assert.equal((await f.send({ headers: { origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await f.send({ path: '/v8/management/config', method: 'GET' })).status, 404);
  assert.deepEqual(f.calls, []);
});

test('Chat Completions enforces the route and key before forwarding', async t => {
  const f = await fixture(t);
  const path = '/v1/chat/completions';
  assert.equal((await f.send({ path, method: 'GET' })).status, 404);
  assert.equal((await f.send({ path: path + '/extra' })).status, 404);
  assert.equal((await f.send({ path, key: 'invalid' })).status, 401);
  assert.deepEqual(f.calls, []);
});

test('Chat Completions preserves JSON and streaming tool calls for account and pool keys', async t => {
  const calls = [];
  const tool = { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
  const json = JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hello' } }] });
  const stream = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [tool] } }] }) + '\n\ndata: [DONE]\n\n';
  const target = await backend(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, auth: req.headers.authorization, body });
    const streaming = JSON.parse(body).stream;
    res.setHeader('content-type', streaming ? 'text/event-stream' : 'application/json');
    res.end(streaming ? stream : json);
  });
  const proxy = gateway({
    accounts: () => [{ id: 'alpha', port: target.address().port, enabled: true }],
    backendKey: () => keyA,
    authorizeKey: key => key === 'single' ? 'alpha' : undefined,
    poolAuthorize: key => key === 'pool',
    poolAvailable: () => true,
    onResult: () => {},
  });
  t.after(() => { for (const server of [proxy, target]) { server.close(); server.closeAllConnections(); } });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const path = '/v1/chat/completions';
  for (const streaming of [false, true]) {
    const body = JSON.stringify({
      model: 'fixture', stream: streaming, messages: [{ role: 'user', content: 'hello' }],
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    });
    const res = await fetch(`http://127.0.0.1:${proxy.address().port}${path}`, {
      method: 'POST', body, signal: AbortSignal.timeout(4000),
      headers: { 'content-type': 'application/json', authorization: streaming ? 'Bearer pool' : 'Bearer single' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), streaming ? 'text/event-stream' : 'application/json');
    assert.equal(await res.text(), streaming ? stream : json);
    assert.deepEqual(calls.shift(), { path, auth: 'Bearer ' + keyA, body });
  }
});

const automatic = { ...pooled, allowFailover: () => true };
const overload = { error: { code: 'server_is_overloaded', type: 'service_unavailable_error',
  headers: { 'retry-after': '368' } } };
function complete(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse);
}

function isolatedRoutes(t) {
  const root = mkdtempSync(join(tmpdir(),'gateway-routes-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const identity = id => (id === 'alpha' ? 'a' : 'b').repeat(64);
  return { root, identity, health:createHealth({identity}), qualityConfig:null, recoveryConfig:{enabled:false} };
}

const handshakeError = { error: {
  type:'server_error', code:'internal_server_error',
  message:'Post "https://example.invalid/responses": utls: TLS handshake: EOF',
} };
function rejectHandshake(res, payload = handshakeError) {
  res.writeHead(500, {'content-type':'application/json'}).end(JSON.stringify(payload));
}

test('TLS EOF preserves the failed response and skips the route on the next independent dispatch', async t => {
  const f = await fixture(t, {...automatic, ...isolatedRoutes(t), reply(res,id) {
    if (id === 'alpha') return rejectHandshake(res);
    complete(res);
  }});
  const first = await f.send({key:'pool'});
  assert.equal(first.status,500);
  assert.deepEqual(await first.json(),handshakeError);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha']);
  const next = await f.send({key:'pool',body:responseBody.replace('fixture','another-model')});
  assert.equal(next.status,200);
  await next.text();
  assert.deepEqual(f.calls.map(c=>c.id),['alpha',betaId]);
});

test('TLS EOF does not move pinned state and the route becomes eligible after the pause', async t => {
  let clock = 1000, first = true;
  const f = await fixture(t, {...automatic, ...isolatedRoutes(t), now:()=>clock, reply(res) {
    if (first) { first=false; return rejectHandshake(res); }
    complete(res);
  }});
  await (await f.send({key:'pool'})).text();
  const pinned = {key:'pool',headers:{'x-codex-turn-state':'opaque'}};
  clock += 59000;
  const paused = await f.send(pinned);
  assert.equal(paused.status,503);
  assert.equal(paused.headers.get('retry-after'),'1');
  await paused.text();
  assert.equal(f.calls.length,1);
  clock += 1000;
  const recovered = await f.send(pinned);
  assert.equal(recovered.status,200);
  await recovered.text();
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','alpha']);
});

test('TLS pause ignores generic EOF, certificate errors and disabled failover', async t => {
  for (const [suffix,enabled] of [['read: EOF',true],['utls: TLS handshake: certificate expired',true],['utls: TLS handshake: EOF',false]]) {
    await t.test(suffix,async t=>{
      let first = true;
      const f = await fixture(t, {...pooled,...isolatedRoutes(t),allowFailover:()=>enabled,reply(res) {
        if (!first) return complete(res);
        first=false;
        rejectHandshake(res,{error:{...handshakeError.error,message:'Post "https://example.invalid/responses": '+suffix}});
      }});
      await (await f.send({key:'pool'})).text();
      await (await f.send({key:'pool'})).text();
      assert.deepEqual(f.calls.map(c=>c.id),['alpha','alpha']);
    });
  }
});

test('overload switches once, skips only the failed model and allows recovery after 368 seconds', async t => {
  let clock = 1000, rejected = false;
  const now = () => clock;
  const health = createHealth({ now });
  const f = await fixture(t, { ...automatic, health, now, reply(res, id) {
    if (id === 'alpha' && !rejected) {
      rejected = true;
      return res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify(overload));
    }
    complete(res);
  } });
  const send = async (model, session) => {
    const res = await f.send({ key: 'pool', body: JSON.stringify({ model, prompt_cache_key: session }) });
    assert.equal(await res.text(), sse);
  };
  await send('sol', 'one');
  assert.deepEqual(f.calls.map(c => c.id), ['alpha', betaId]);
  assert.equal(health.snapshot()[0].until, 369000);
  assert.equal(health.snapshot()[0].outcome, 'success');
  await send('sol', 'two');
  f.rows[1].enabled=false;
  await send('other', 'three');
  assert.deepEqual(f.calls.slice(2).map(c => c.id), [betaId, 'alpha']);
  f.rows[1].enabled = false;
  const blocked = await f.send({ key: 'pool', body: '{"model":"sol"}' });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get('retry-after'), '368');
  assert.match(await blocked.text(), /上游过载/);
  clock += 368000;
  await send('sol', 'four');
  assert.deepEqual(health.snapshot(), []);
});

test('an expired overload loses movable traffic to a healthy peer without breaking model or owner isolation', async t => {
  let clock = 1000;
  const now = () => clock;
  const health = createHealth({ now });
  const f = await fixture(t, { ...automatic, health, now });
  const send = async (task, model, pinned = false) => {
    const headers = { 'thread-id': task };
    if (pinned) headers['x-codex-turn-state'] = 'opaque';
    const response = await f.send({ key: 'pool', headers, body: JSON.stringify({ model, input: 'full' }) });
    assert.equal(await response.text(), sse);
    return f.calls.at(-1).id;
  };
  assert.equal(await send('movable', 'astra'), 'alpha');
  assert.equal(await send('bound', 'astra'), 'alpha');
  health.acquire('alpha', 'astra', true, true)(failureOf(502, overload, {}, clock), false);
  clock += 368000;
  assert.equal(await send('movable', 'sol'), 'alpha');
  assert.equal(await send('movable', 'astra'), betaId);
  assert.equal(health.snapshot().length, 1);
  assert.equal(await send('bound', 'astra', true), 'alpha');
  assert.deepEqual(health.snapshot(), []);
  assert.equal(await send('movable', 'astra'), betaId);
});

test('wrapped no-auth overload and explicit quota rejection each allow one alternate', async t => {
  const errors = [
    [503, { error: { code: 'internal_server_error', message: 'auth_unavailable: no auth available (last upstream error: server_is_overloaded: busy)' } }],
    [429, { error: { type: 'usage_limit_reached', resets_in_seconds: 120 } }],
    [401, { error: { code: 'token_expired' } }],
    [403, { error: { code: 'model_access_denied' } }],
  ];
  for (const [status, payload] of errors) {
    const f = await fixture(t, { ...automatic, reply(res, id) {
      if (id !== 'alpha') return complete(res);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    } });
    assert.equal(await (await f.send({ key: 'pool' })).text(), sse);
    assert.deepEqual(f.calls.map(c => c.id), ['alpha', betaId]);
  }
});

test('ambiguous failures, fixed credentials and server-bound continuations never replay', async t => {
  for (const [payload, options] of [[{ error: { message: 'unknown' } }, { key: 'pool' }],
    [overload, {}], [overload, { key: 'pool', body: '{"model":"sol","conversation":"existing"}' }]]) {
    const f = await fixture(t, { ...automatic, reply(res) {
      res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    } });
    assert.deepEqual(await (await f.send(options)).json(), payload);
    assert.equal(f.calls.length, 1);
  }
});

test('a streamed error cools subsequent calls without replaying partial output', async t => {
  const health = createHealth();
  const f = await fixture(t, { ...automatic, health, reply(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"response.output_text.delta","delta":"partial"}\n\ndata: ' + JSON.stringify(overload) + '\n\n');
  } });
  assert.match(await (await f.send({ key: 'pool' })).text(), /partial/);
  assert.equal(f.calls.length, 1);
  assert.equal(health.snapshot()[0].reason, 'overload');
});

test('one recovery request at a time, bounded backoff, stale completions cannot clear a newer failure', () => {
  let time = 0;
  const health = createHealth({ now: () => time });
  const take = () => health.acquire('a', 'sol', true, true);
  const old = take();
  take()({ reason: 'overload' }, false);
  old(null, true);
  for (const seconds of [60, 120, 240, 480, 600, 600]) {
    assert.equal(health.snapshot()[0].until, time + seconds * 1000);
    assert.equal(take(), null);
    time += seconds * 1000;
    const release = take();
    assert.equal(take(), null);
    release({ reason: 'overload' }, false);
  }
  time += 600000;
  take()(null, false);
  take()(null, true);
  assert.deepEqual(health.snapshot(), []);
});

test('auth waits for a changed credential, and quota honors its explicit reset', () => {
  let token = 'first';
  const health = createHealth({ now: () => 1000, credential: () => token });
  const take = () => health.acquire('a', 'sol', true, true);
  take()({ reason: 'auth' }, false);
  assert.equal(take(), null);
  assert.ok(!JSON.stringify(health.snapshot()).includes(token));
  token = 'second';
  take()(null, true);
  take()(failureOf(429, { error: { type: 'usage_limit_reached', resets_at: 600 } }, {}, 1000), false);
  assert.equal(health.snapshot()[0].until, 600000);
  assert.equal(health.acquire('a', 'other', true, true), null);
});

test('manual tags apply live to pool selection, preserve fixed access and enforce daily attempts', async t => {
  const { changeTags } = await import('../admin/tags.mjs');
  const root = mkdtempSync(join(tmpdir(), 'manual-tags-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  let time = new Date(2026, 0, 2, 9).getTime();
  const f = await fixture(t, { ...pooled, root, now: () => time });
  const rule = {color:'blue', enabled:true, priority:'high', limit:1};
  const edit = input => changeTags(root, input, Error);
  const tag = edit({action:'tag-create', name:'限量', rule}).tags[0].id;
  edit({action:'tag-move', tag, ids:[betaId]});
  const send = async (task='cache-a') => {
    const response = await f.send({key:'pool',body:JSON.stringify({prompt_cache_key:task})});
    await response.text();
    return response.status;
  };
  assert.deepEqual(await Promise.all([send('first'),send()]), [200,200]);
  assert.deepEqual(f.calls.map(c => c.id).sort(), [betaId,'alpha'].sort());
  time = new Date(2026, 0, 3, 9).getTime();
  assert.equal(await send(), 200);
  assert.equal(f.calls.at(-1).id, 'alpha');
  assert.equal(await send('fresh'), 200);
  assert.equal(f.calls.at(-1).id, betaId);
  edit({action:'tag-move', tag, ids:['alpha']});
  edit({action:'tag-rename', tag, name:'等待', rule:{...rule,enabled:false}});
  assert.equal(await send(), 503);
  const fixed = await f.send();
  assert.equal(fixed.status, 200);
  await fixed.text();
  edit({action:'tag-move', tag:'', ids:['alpha']});
  assert.equal(await send(), 200);
  assert.equal(f.calls.at(-1).id, 'alpha');
});

test('trial slots persist across policy instances and missed slots do not accumulate', async t => {
  const { changeTags } = await import('../admin/tags.mjs');
  const { tagPolicy } = await import('./tags.mjs');
  const root = mkdtempSync(join(tmpdir(), 'trial-tags-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  let time = new Date(2026, 0, 2, 1).getTime();
  const rule = {color:'amber', enabled:true, priority:'trial', limit:4};
  const tag = changeTags(root, {action:'tag-create', name:'试用', rule}, Error).tags[0].id;
  changeTags(root, {action:'tag-move', tag, ids:['alpha','beta']}, Error);
  const take = id => tagPolicy(root, () => time).snapshot().charge(id);
  assert.equal(take('alpha'), true);
  assert.equal(take('alpha'), false);
  assert.equal(take('beta'), true);
  time = new Date(2026, 0, 2, 19).getTime();
  assert.equal(take('alpha'), true);
  assert.equal(take('alpha'), false);
  time = new Date(2026, 0, 3, 1).getTime();
  assert.equal(take('alpha'), true);
});

test('paused tags block pinned sessions and retry destinations', async t => {
  const {changeTags}=await import('../admin/tags.mjs');
  const root=mkdtempSync(join(tmpdir(),'tag-pin-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const f=await fixture(t,{...pooled,root,successBody:sse.replace('"response":{','"response":{"id":"bound",')});
  const send=async (body=responseBody)=>{const r=await f.send({key:'pool',body});await r.text();return r.status};
  assert.equal(await send(),200);
  const rule={enabled:false,priority:'normal',limit:null,color:'gray'};
  const tag=changeTags(root,{action:'tag-create',name:'等待',rule},Error).tags[0].id;
  const move=(tag,ids)=>changeTags(root,{action:'tag-move',tag,ids},Error);
  move(tag,['alpha']);
  assert.equal(await send(JSON.stringify({...JSON.parse(responseBody),previous_response_id:'bound'})),503);
  assert.equal(f.calls.length,1);
  move('', ['alpha']);move(tag,[betaId]);f.status(429);
  assert.equal(await send(),429);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','alpha']);
});

test('daily cap survives gateway reconstruction and retains tag membership',async t=>{
  const {changeTags}=await import('../admin/tags.mjs');
  const root=mkdtempSync(join(tmpdir(),'tag-restart-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const tag=changeTags(root,{action:'tag-create',name:'旧组'},Error).tags[0].id;
  changeTags(root,{action:'tag-move',tag,ids:['alpha']},Error);
  changeTags(root,{action:'tag-rename',tag,name:'旧组',rule:{enabled:true,priority:'high',limit:1,color:'green'}},Error);
  for(const expected of ['alpha',betaId]){
    const f=await fixture(t,{...pooled,root});
    const r=await f.send({key:'pool'});await r.text();assert.equal(r.status,200);
    assert.equal(f.calls[0].id,expected);
  }
});

test('100 consecutive requests stay on one account across cache keys, missing IDs and quota changes', async t => {
  let left = 100;
  const f = await fixture(t, { ...pooled, quotaHint: r => r.id === 'alpha' ? left : 90 });
  for (let i = 0; i < 100; i++) {
    left = i === 0 ? 100 : [20, 19, 1, null][i % 4];
    const body = i % 2 ? '{}' : JSON.stringify({prompt_cache_key:'task-'+i});
    const res = await f.send({ key:'pool', body });
    assert.equal(await res.text(), sse);
  }
  assert.deepEqual(f.calls.map(c => c.id), Array(100).fill('alpha'));
});

test('urgent forecast needs a known alternative, respects pinned sessions and never bounces on refill', async t => {
  let urgent = false, other = null;
  const f = await fixture(t, { ...pooled, quotaHint:r=>r.id==='alpha' ? (urgent ? 2 : 100) : other,
    quotaForecast:r=>({urgent: urgent && r.id==='alpha'}) });
  const send = async (headers={}) => assert.equal(await (await f.send({key:'pool',headers})).text(),sse);
  await send({'session-id':'pinned'});
  urgent = true;
  await send();
  other = 80;
  await send();
  await send({'session-id':'pinned'});
  urgent = false;
  await send();
  assert.deepEqual(f.calls.map(c=>c.id), ['alpha','alpha',betaId,'alpha',betaId]);
});

test('exhaustion switches once, prefers longer measured runway, and refill does not pull traffic back', async t => {
  let left = 100;
  const f = await fixture(t, {
    ...pooled,
    quotaHint: row => ({alpha:left, gamma:40})[row.id] ?? 80,
    quotaForecast: row => ({ms: row.id==='gamma' ? 900000 : 300000}),
  });
  const send = async () => assert.equal(await (await f.send({key:'pool',body:'{}'})).text(),sse);
  await send();
  const third = await backend((req,res)=>{ f.calls.push({id:'gamma'}); req.resume(); complete(res); });
  t.after(()=>{third.closeAllConnections(); third.close();});
  f.rows.push({id:'gamma',port:third.address().port,enabled:true});
  left = 0;
  await send();
  left = 100;
  await send();
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','gamma','gamma']);
});

test('thread survives session changes, different models, interleaving and a gateway restart', async t => {
  const root=mkdtempSync(join(tmpdir(),'task-restart-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const records=[];
  const options={...pooled,root,persistBindings:true,onRequest:r=>records.push(r)};
  let f=await fixture(t,options);
  const send=async (thread,session,model,cache) => {
    const res=await f.send({key:'pool',headers:{'thread-id':thread,'session-id':session},
      body:JSON.stringify({model,input:'private synthetic message',prompt_cache_key:cache})});
    assert.equal(await res.text(),sse);
    return JSON.parse(f.calls.at(-1).body).prompt_cache_key;
  };
  const key=await send('private-A','one','model-a');
  assert.match(key,/^[a-f0-9]{64}$/);
  f.rows[0].enabled=false;
  await send('private-B','one','model-a','client-key');
  f.rows[0].enabled=true;
  assert.equal(await send('private-A','two','model-b'),key);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha',betaId,'alpha']);
  await f.close();
  f=await fixture(t,options);
  assert.equal(await send('private-B','three','model-b','client-key'),'client-key');
  assert.equal(await send('private-A','four','model-a'),key);
  assert.deepEqual(f.calls.map(c=>c.id),[betaId,'alpha']);
  assert.deepEqual(records.map(r=>r.task),[records[0].task,records[1].task,records[0].task,records[1].task,records[0].task]);
  assert.notEqual(records[0].task,records[1].task);
  assert.equal(records.at(-1).routeReason,'stay');
  const file=join(root,'task-bindings.sqlite');
  assert.equal(statSync(file).mode & 0o777,0o600);
  assert.doesNotMatch(readFileSync(file).toString(),/private-A|private-B|private synthetic message|client-key/);
});

test('new chats avoid forecast depletion, existing chats stay until urgent, opaque turns stay pinned',async t=>{
  let risk=false,urgent=false;
  const records=[];
  const f=await fixture(t,{...pooled,onRequest:r=>records.push(r),quotaHint:r=>r.id==='alpha'?(risk?12:100):80,
    quotaForecast:r=>r.id==='alpha'?{risk,urgent}:null});
  const send=async (id,opaque=false)=>{
    const res=await f.send({key:'pool',headers:{'thread-id':id,...(opaque?{'x-codex-turn-state':'state'}:{})},body:'{"input":"full"}'});
    assert.equal(await res.text(),sse);
  };
  await send('A'); risk=true; await send('B'); await send('A');
  urgent=true; await send('A',true); await send('A'); risk=urgent=false; await send('A');
  assert.deepEqual(f.calls.map(c=>c.id),['alpha',betaId,'alpha','alpha',betaId,betaId]);
  assert.deepEqual(records.map(r=>r.routeReason),['new','reserve','warning','warning','low','stay']);
});

for (const stream of [true,false]) test('previous response follows original owner across restart, stream='+stream,async t=>{
  const root=mkdtempSync(join(tmpdir(),'parent-restart-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const records=[];
  let n=0;
  const options={...automatic,root,persistBindings:true,onRequest:r=>records.push(r),reply(res){
    const response={id:'private-response-'+(++n),status:'completed',output:[]};
    res.writeHead(200,{'content-type':stream?'text/event-stream':'application/json'});
    res.end(stream?'data: '+JSON.stringify({type:'response.completed',response})+'\n\n':JSON.stringify(response));
  }};
  let f=await fixture(t,options);
  f.rows[0].enabled=false;
  await (await f.send({key:'pool',headers:{'thread-id':'A'},body:'{"input":"first"}'})).text();
  await f.close();
  f=await fixture(t,options);
  const send=async (id,headers={})=>{
    const res=await f.send({key:'pool',headers,body:JSON.stringify({previous_response_id:id,input:'followup'})});
    await res.text();return res.status;
  };
  assert.equal(await send('private-response-1'),200);
  assert.equal(f.calls[0].id,betaId);
  assert.equal(records[0].task,records[1].task);
  assert.equal(records[1].routeReason,'parent');
  assert.equal(await send('unknown'),409);
  assert.equal(await send('private-response-1',{'thread-id':'B'}),409);
  f.rows[1].enabled=false;
  assert.equal(await send('private-response-2'),503);
  assert.equal(f.calls.length,1);
  assert.ok(!JSON.stringify(records).includes('private-response'));
  assert.ok(!readFileSync(join(root,'task-bindings.sqlite')).includes('private-response'));
});

test('bound task at concurrency limit selects an available second account',async t=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const f=await fixture(t,{...pooled,...isolatedRoutes(t),reply:async (res,id)=>{if(id==="alpha") await gate;complete(res);}});
  try {
    const calls=Array.from({length:Number(process.env.UMA_ACCOUNT_MAX_CONCURRENT ?? 2)},()=>f.send({key:'pool'}));
    for(let i=0;i<100 && f.calls.length<calls.length;i++) await new Promise(r=>setTimeout(r,5));
    assert.equal(f.calls.length,calls.length);
    const moved=await f.send({key:'pool'});
    assert.equal(moved.status,200);
    await moved.text();
    assert.equal(f.calls.at(-1).id,betaId);
    release();
    for(const res of await Promise.all(calls)) await res.text();
  } finally {release();}
});

test('unsafe binding storage cannot redirect a chat or overwrite another file',async t=>{
  const {symlinkSync,writeFileSync}=await import('node:fs');
  const root=mkdtempSync(join(tmpdir(),'unsafe-bindings-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const other=join(root,'other');
  writeFileSync(other,'keep',{mode:0o600});
  symlinkSync(other,join(root,'task-bindings.sqlite'));
  const f=await fixture(t,{...pooled,root,persistBindings:true});
  const res=await f.send({key:'pool'});
  assert.equal(res.status,503);
  assert.equal((await res.json()).error.code,'binding_unavailable');
  assert.equal(f.calls.length,0);
  assert.equal(readFileSync(other,'utf8'),'keep');
});

test('same thread never migrates tool or file continuations on low quota',async t=>{
  let urgent=false;
  const f=await fixture(t,{...pooled,quotaHint:r=>r.id==='alpha'?(urgent?1:100):80,
    quotaForecast:r=>({urgent:urgent && r.id==='alpha'})});
  const send=async input=>assert.equal(await (await f.send({key:'pool',headers:{'thread-id':'A'},body:JSON.stringify({input})})).text(),sse);
  await send('start'); urgent=true;
  await send([{type:'function_call_output',call_id:'one',output:'done'}]);
  await send([{role:'user',content:[{type:'input_file',file_id:'file-one'}]}]);
  await send([{role:'user',content:[{type:'input_text',text:'full standalone input'}]}]);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','alpha','alpha',betaId]);
});

test('UMA chat chains stay separate across models and restart without rewriting the request',async t=>{
  const root=mkdtempSync(join(tmpdir(),'uma-chat-chain-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let seq=0;
  const records=[];
  const options={...pooled,root,persistBindings:true,onRequest:r=>records.push(r),reply(res){
    const message=++seq===1 ? {tool_calls:[{id:'synthetic-tool-id'}]} : {content:'synthetic answer '+seq};
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
  }};
  let f=await fixture(t,options);
  const send=async (messages,model='one')=>{
    const body=JSON.stringify({model,messages});
    const r=await f.send({key:'pool',path:'/v1/chat/completions',body});
    assert.equal(r.status,200);await r.text();
    assert.equal(f.calls.at(-1).body,body);
    return f.calls.at(-1).id;
  };
  const user={role:'user',content:'same opening'};
  assert.equal(await send([user]),'alpha');
  f.rows[0].enabled=false;
  assert.equal(await send([user]),betaId);
  await f.close();f=await fixture(t,options);
  assert.equal(await send([user,{role:'assistant',tool_calls:[{id:'synthetic-tool-id'}]},{role:'tool',tool_call_id:'synthetic-tool-id',content:'ok'}],'two'),'alpha');
  assert.equal(await send([user,{role:'assistant',content:'synthetic answer 2'},user],'two'),betaId);
  assert.equal(records[0].task,records[2].task);
  assert.equal(records[1].task,records[3].task);
  assert.notEqual(records[0].task,records[1].task);
  assert.equal(records[2].routeReason,'tool/stay');
  assert.equal(records[3].routeReason,'reply/stay');
});

test('pooled Chat recognizes stable session headers and preserves caller keys and unmarked payloads',async t=>{
  const records=[];
  const f=await fixture(t,{...pooled,onRequest:r=>records.push(r)});
  const send=async(headers,body='{"messages":[],"id":9007199254740993}')=>{
    const r=await f.send({path:'/v1/chat/completions',key:'pool',headers,body});
    assert.equal(r.status,200);await r.text();return f.calls.at(-1).body;
  };
  const first=await send({'thread-id':'same'});
  assert.match(first,/^\{"prompt_cache_key":"[a-f0-9]{64}","messages":\[\],"id":9007199254740993\}$/);
  for(const name of ['session-id','conversation_id','session_id','x-session-id']){
    assert.equal(await send({[name]:'same'}),first);
    assert.equal(records.at(-1).task,records[0].task);
  }
  assert.notEqual(await send({'thread-id':'different'}),first);
  const explicit='{"messages":[],"prompt_cache_key":"caller"}';
  assert.equal(await send({'thread-id':'same'},explicit),explicit);
  assert.equal(await send({}),'{"messages":[],"id":9007199254740993}');
});

test('manual recovery may probe a cooling model once while account limits still apply', () => {
  const health = createHealth({ now: () => 1000 });
  const take = (manual = false) => health.acquire('a', 'astra', true, true, { manual });
  take()({ reason: 'overload' }, false);
  assert.equal(take(), null);
  const first = take(true);
  assert.equal(take(true), null);
  first(null, false);
  assert.equal(take(), null);
  take(true)(null, true);
  assert.deepEqual(health.snapshot(), []);
  take()({ reason: 'quota' }, false);
  assert.equal(take(true), null);
});
