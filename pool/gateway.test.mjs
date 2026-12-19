import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createPolicy } from './policy.mjs';
import { serveRecovery, requestRecovery } from '../runtime/pool-status.mjs';
import { execFileSync } from 'node:child_process';
import { healthStore } from './health-store.mjs';
import { quotaAvailability } from './quota-availability.mjs';
import { isTransientFault } from './fault-policy.mjs';
import { connect } from 'node:net';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHealth, failureOf } from './health.mjs';
import { clientKey, gateway } from './gateway.mjs';
import { observeBody } from './observe.mjs';

test('Messages recovery requires a matching stop for every streamed content block', () => {
  const start = {type:'content_block_start', index:0, content_block:{type:'text',text:''}};
  const delta = {type:'content_block_delta', index:0, delta:{type:'text_delta',text:'ok'}};
  const stop = {type:'content_block_stop', index:0};
  function confirmed(...blocks) {
    const observer = observeBody('messages','text/event-stream',undefined,Date.now,null,null,null,{choices:1});
    for (const event of [
      {type:'message_start',message:{type:'message',id:'msg_1',model:'fixture',role:'assistant',content:[]}},
      ...blocks, {type:'message_delta',delta:{stop_reason:'end_turn'}}, {type:'message_stop'},
    ]) observer.push(Buffer.from(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
    observer.end();
    return observer.state.trialCompleted;
  }
  assert.equal(confirmed(start,delta,stop),true);
  assert.equal(confirmed(start,delta),false);
  assert.equal(confirmed(start,delta,{...stop,index:1}),false);
  assert.equal(confirmed(delta,stop),false);
  assert.equal(confirmed(start,delta,stop,stop),false);
  assert.equal(confirmed(start,delta,stop,{...start,index:1},{...stop,index:1}),true);
});

const keyA = 'a'.repeat(64), keyB = 'b'.repeat(64);
const betaId = `2${'b'.repeat(63)}`;
const responseBody = '{"model":"fixture","prompt_cache_key":"cache-a","stream":true}';
const output = [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }];
const sse = 'event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: {
  id: 'resp_fixture', status: 'completed', output, usage: { input_tokens_details: { cached_tokens: 1280 } },
} }) + '\n\n';
const identity = id => ({ alpha: '1', [betaId]: '2', gamma: '3', a: '4' })[id].repeat(64);

function testGateway(t, options) {
  const { root = mkdtempSync(join(tmpdir(), 'uma-gateway-')), now } = options;
  if (!options.root) t.after(() => rmSync(root, { recursive: true, force: true }));
  const health = options.health ?? createHealth({ identity, now });
  return gateway({ identity, ...options, root, health });
}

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
    if (reply) return reply(res, id, req.headers);
    const code = id === 'alpha' ? status : 200;
    res.writeHead(code, { 'content-type': code === 200 ? 'text/event-stream' : 'application/json', 'retry-after': '30' });
    res.end(code === 200 ? successBody : '{"error":{"code":"quota"}}');
  };
  const a = await backend(handler('alpha'));
  const b = await backend(handler(betaId));
  const rows = [{ id: 'alpha', port: a.address().port, enabled: true }, { id: betaId, port: b.address().port, enabled: true }];
  const proxy = testGateway(t, { accounts: () => rows, backendKey: id => id === 'alpha' ? keyA : keyB, onResult: r => results.push(r), ...gatewayOptions });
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
  return { base, calls, results, rows, send, reserveProbe: proxy.reserveProbe, recoverModel: proxy.recoverModel,
    close:()=>new Promise(resolve=>{proxy.close(resolve);proxy.closeAllConnections();}), status: code => { status = code; } };
}

const pooled = { poolAuthorize: key => key === 'pool', allowFailover: status => status === 429 };

test('Image 2.6 uses authenticated image dispatch and verifies large JSON results', async t => {
  const records = [], path = '/v1/images/generations';
  const output = JSON.stringify({data:[{b64_json:'A'.repeat(1200000)}],usage:{output_tokens:72}});
  const f = await fixture(t, {...pooled, onRequest:r=>records.push(r), reply(res) {
    res.writeHead(200, {'content-type':'application/json'}); res.end(output);
  }});
  const request = (model, extra={}) => JSON.stringify({model,prompt:'mountains',...extra});
  assert.equal((await f.send({path,key:'wrong'})).status,401);
  assert.equal((await f.send({path,body:request('gpt-5')})).status,400);
  assert.equal((await f.send({path,body:request('gpt-image-2.6',{stream:true})})).status,400);
  assert.equal(f.calls.length,0);
  for (const model of ['gpt-image-2.6','gpt-image-2.6-sunburst','gpt-image-2.6-flare']) {
    const body = request(model);
    const res = await f.send({path,body,key:model.endsWith('flare') ? undefined : 'pool'});
    assert.equal(res.status,200);
    assert.ok(await res.text() === output);
    assert.equal(f.calls.at(-1).path,path);
    assert.equal(f.calls.at(-1).body,body);
    assert.equal(records.at(-1).success,true);
    assert.equal(records.at(-1).outputTokens,72);
    assert.equal(records.at(-1).model,model);
  }
});

const requestObservationLimit = 1024 * 1024;
const padRequest = (body, bytes) => body.replace('填', '填' + 'a'.repeat(bytes - Buffer.byteLength(body)));

async function assertRequestError(f, path, body, status, code) {
  const res = await f.send({path,body});
  assert.equal(res.status,status);
  assert.equal((await res.json()).error.code,code);
}

function messagesFixture(t, options = {}) {
  return fixture(t, {
    authorizeKey: (key,path) => key === clientKey('alpha',keyA) && path === '/v1/messages' ? 'alpha' : null,
    connectExecutor(row, callback) {
      const socket = connect(row.port,'127.0.0.1');
      const onError = err => callback(err);
      socket.once('error',onError);
      socket.once('connect',() => {
        socket.removeListener('error',onError);
        callback(null,socket);
      });
    },
    reply(res) {
      res.writeHead(200,{'content-type':'application/json'}).end(
        '{"type":"message","role":"assistant","id":"msg_fixture","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}');
    },
    ...options,
  });
}

test('Images observes the normalized request byte count and forwards last duplicate values', async t => {
  const path = '/v1/images/generations', records = [];
  const model = 'gpt-image-2.6-flare';
  const f = await fixture(t,{onRequest:r => records.push(r), reply(res) {
    res.writeHead(200,{'content-type':'application/json'}).end('{"data":[{"b64_json":"fixture"}]}');
  }});
  for (const offset of [-1,0,1]) {
    const normalized = padRequest(`{"model":"${model}","prompt":"填"}`,requestObservationLimit + offset);
    const body = '{ "model":"superseded", "prompt":"", ' + normalized.slice(1);
    const res = await f.send({path,body});
    assert.equal(res.status,200);
    await res.text();
    assert.ok(f.calls.at(-1).body === normalized, 'normalized body differs');
    assert.equal(records.at(-1).model,offset > 0 ? null : model);
  }
});

test('Images preserves syntactic, model, prompt, stream and inbound byte errors', async t => {
  const f = await fixture(t);
  const path = '/v1/images/generations';
  for (const [body,code] of [
    ['{','invalid_json'], ['null','unsupported_image_model'],
    ['{"model":"unknown","prompt":"","stream":true}','unsupported_image_model'],
    ['{"model":"gpt-image-2.6","prompt":" ","stream":true}','invalid_prompt'],
    ['{"model":"gpt-image-2.6","prompt":"ok","stream":null}','image_stream_unsupported'],
  ]) await assertRequestError(f,path,body,400,code);
  await assertRequestError(f,path,padRequest('{"model":"gpt-image-2.6","prompt":"填"}',16 * requestObservationLimit + 1),413,'request_too_large');
  assert.equal(f.calls.length,0);
});

test('Messages observes the original byte count and forwards original bytes', async t => {
  const path = '/v1/messages?beta=true', records = [];
  const f = await messagesFixture(t,{onRequest:r => records.push(r)});
  for (const offset of [-1,0,1]) {
    const body = padRequest('{ "model":"first", "model":"fixture", "messages":null, "messages":[], "extra":"填", "id":9007199254740993 }',requestObservationLimit + offset);
    const res = await f.send({path,body});
    assert.equal(res.status,200);
    await res.text();
    assert.equal(f.calls.at(-1).path,path);
    assert.ok(f.calls.at(-1).body === body, 'original body differs');
    assert.equal(records.at(-1).model,offset > 0 ? null : 'fixture');
  }
  const res = await f.send({path,body:'{"model":"sk-not-a-model","messages":[]}'});
  assert.equal(res.status,200);
  await res.text();
  assert.equal(records.at(-1).model,null);
});

test('Messages continues to validate tool references above the observation limit', async t => {
  const f = await messagesFixture(t);
  const path = '/v1/messages';
  for (const body of ['{','null','{"messages":{}}']) await assertRequestError(f,path,body,400,'invalid_messages');
  const request = blocks => JSON.stringify({messages:[{content:blocks}],extra:'填'});
  const tool = id => ({type:'tool_use',id});
  const refs = Array.from({length:129},(_,i) => tool(`fixture_${i}`));
  await assertRequestError(f,path,padRequest(request([tool('a'.repeat(513))]),requestObservationLimit + 1),400,'invalid_tool_reference');
  await assertRequestError(f,path,request(refs),400,'too_many_tool_references');
  // Repeated references count once; 128 unique references reach the ownership check.
  await assertRequestError(f,path,request([...refs.slice(0,128),{type:'tool_result',tool_use_id:'fixture_0'}]),409,'unknown_response_owner');
  assert.equal(f.calls.length,0);
});

test('image failures are not replayed across accounts', async t => {
  const f = await fixture(t,pooled);
  f.status(429);
  const res = await f.send({path:'/v1/images/generations',key:'pool',body:'{"model":"gpt-image-2.6","prompt":"mountains"}'});
  assert.equal(res.status,429);
  assert.equal(f.calls.length,1);
});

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

test('额度写入期间初次选路拒绝派发，锁释放后新请求恢复，坏记录仍拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'quota-admission-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const f = await fixture(t, {...pooled, root, persistBindings:true});
  quotaAvailability(root).snapshot();
  const dir = join(root, 'routing-quota'), lock = join(dir, 'write.lock');
  async function denied() {
    const res = await f.send({key:'pool'});
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'quota_state_unavailable');
  }
  mkdirSync(lock, {mode:0o700});
  await denied();
  assert.equal(f.calls.length, 0);
  rmdirSync(lock);
  const next = await f.send({key:'pool'});
  assert.equal(next.status, 200);
  assert.equal(await next.text(), sse);
  writeFileSync(join(dir, 'availability.json'), '{');
  await denied();
  assert.equal(f.calls.length, 1);
});

for (const key of ['pool', clientKey('alpha', keyA)]) {
  test(`混合故障：${key === 'pool' ? '号池' : '固定'}入口的命名请求仍能在原账号恢复`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'quota-user-trial-'));
    t.after(() => rmSync(root, {recursive:true, force:true}));
    const now = () => 1000;
    const health = createHealth({root, now, identity});
    const successBody = sse.replace('"status":"completed"', '"model":"fixture","status":"completed"');
    const f = await fixture(t, {...pooled, root, now, health, persistBindings:true, successBody});
    assert.ok(health.recordFailure('alpha', 'fixture', {reason:'quota', until:1000}));
    assert.ok(health.recordFailure('alpha', null, {reason:'temporary', until:1000}));
    assert.ok(health.recordFailure('alpha', 'other', {reason:'overload', until:2000}));
    const response = await f.send({key});
    assert.equal(response.status, 200);
    assert.equal(await response.text(), successBody);
    assert.deepEqual(f.calls.map(row => row.id), ['alpha']);
    assert.deepEqual(health.snapshot().map(row => [row.reason, row.model]), [['overload', 'other']]);
  });
}

test('header timeout closes the backend without replaying the generation', { timeout: 5000 }, async t => {
  const records = [];
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  const f = await fixture(t, { ...pooled, allowFailover: () => true, responseHeaderTimeoutMs: 120,
    onRequest: row => records.push(row), reply: res => res.once('close', closed) });
  const res = await f.send({ key: 'pool' });
  assert.equal(res.status, 504);
  assert.equal(res.headers.get('x-should-retry'), 'false');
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
  const headers = { 'thread-id': 'tool-task' };
  const first = await f.send({ headers, body: '{"input":"start"}' });
  assert.equal(await first.text(), sse);
  const res = await f.send({ headers, body });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), sse);
  assert.deepEqual(f.calls.map(c => c.id), ['alpha', 'alpha']);
  assert.equal(f.calls[1].body, body);
});

test('UMA affinity keeps the account and cache key across steps, including failover', async t => {
  let expired = false;
  const f = await fixture(t, { ...automatic, reply(res, id) {
    if (expired && id === 'alpha') return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"code":"token_expired"}}');
    complete(res);
  } });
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
  expired = true;
  await send('one', 4);
  expired = false;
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
    const headers = { 'x-client-request-id': 'same' };
    assert.equal(await (await f.send({ key: 'pool', headers, body: '{}' })).text(), sse);
    const opaque = await f.send({ key: 'pool', headers: { ...headers, 'x-codex-turn-state':'opaque' }, body: '{}' });
    assert.equal(opaque.status, 409);
    assert.equal((await opaque.json()).error.code, 'unknown_response_owner');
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
  const proxy = testGateway(t, {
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

test('overload switches once, skips only the failed model and allows recovery after 368 seconds', async t => {
  let clock = 1000, rejected = false;
  const now = () => clock;
  const health = createHealth({ identity, now });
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
  // An unbound request cannot carry a failure streak across a server deadline.
  await send('sol');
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
  assert.equal(health.beginProbe('alpha', 'sol'), null);
  clock += 368000;
  assert.equal(health.acquire('alpha', 'sol', true), null);
  await send('sol', 'four');
  assert.equal(f.calls.at(-1).id, 'alpha');
  assert.deepEqual(health.snapshot(), []);
});

test('an expired overload loses movable traffic to a healthy peer without breaking model or owner isolation', async t => {
  let clock = 1000;
  const now = () => clock;
  const health = createHealth({ identity, now });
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
  const healthy = await f.send({ key: 'pool', body: '{"model":"astra","input":"full"}' });
  assert.equal(await healthy.text(), sse);
  assert.equal(f.calls.at(-1).id, betaId);
  assert.equal(health.snapshot().length, 1);
  assert.equal(await send('bound', 'astra', true), 'alpha');
  assert.deepEqual(health.snapshot(), []);
  assert.equal(await send('movable', 'astra'), 'alpha');
});

test('a fixed overdue overload trial is single-flight across health readers and probes', async t => {
  let clock = 1000;
  const now = () => clock;
  const root = mkdtempSync(join(tmpdir(), 'uma-overload-trial-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const health = createHealth({ root, identity, now }), peer = createHealth({ root, identity, now });
  const { promise: arrived, resolve: entered } = Promise.withResolvers();
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const f = await fixture(t, { ...automatic, root, health, now, reply: async res => {
    entered();
    await gate;
    complete(res);
  } });
  health.recordFailure('alpha', 'fixture', { reason: 'overload' });
  clock += 59_999;
  assert.equal(await (await f.send()).json().then(p => p.error.code), 'account_unavailable');
  assert.equal(f.calls.length, 0);
  clock++;
  const request = f.send();
  try {
    await Promise.race([arrived, request.then(() => assert.fail('the trial did not reach the fixture'))]);
    assert.equal(peer.snapshot()[0].probing, true);
    assert.equal(peer.beginProbe('alpha', 'fixture'), null);
    assert.equal(peer.beginOverloadTrial('alpha', 'fixture', identity('alpha')), null);
    assert.equal(await (await f.send()).json().then(p => p.error.code), 'account_unavailable');
    assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
  } finally { release(); }
  assert.equal(await (await request).text(), sse);
  assert.deepEqual(peer.snapshot(), []);
});

test('identified new task uses normal sorting for an overdue overload, without replay on rejection', async t => {
  let clock = 1000;
  const now = () => clock;
  const health = createHealth({ identity, now });
  const f = await fixture(t, { ...automatic, health, now, reply(res, id) {
    if (id === 'alpha') return res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify(overload));
    complete(res);
  } });
  health.recordFailure('alpha', 'fixture', { reason: 'overload' });
  clock += 60_000;
  const response = await f.send({ key: 'pool', headers: { 'thread-id': 'new-task' }, body: '{"model":"fixture","input":"full"}' });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), overload);
  assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
  assert.equal(health.snapshot()[0].until, clock + 368_000);
});

test('incomplete overload trial backs off and stale success cannot clear a newer version', async t => {
  let clock = 1000;
  const now = () => clock;
  const health = createHealth({ identity, now });
  let injectNewer = false;
  const f = await fixture(t, { health, now, reply(res) {
    if (injectNewer) {
      health.recordFailure('alpha', 'fixture', { reason: 'overload', until: clock + 400_000 });
      return complete(res);
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"response.output_text.delta","delta":"partial"}\n\n');
  } });
  health.recordFailure('alpha', 'fixture', { reason: 'overload' });
  clock += 60_000;
  assert.match(await (await f.send()).text(), /partial/);
  assert.equal(health.snapshot()[0].until, clock + 120_000);
  clock += 120_000;
  injectNewer = true;
  assert.equal(await (await f.send()).text(), sse);
  assert.equal(health.snapshot()[0].until, clock + 400_000);
  assert.equal(health.snapshot()[0].probing, false);
});

test('overload trial authorization requires exact model and current owner, no other applicable faults or active probe', () => {
  let clock = 1000;
  const health = createHealth({ identity, now: () => clock });
  const owner = identity('alpha');
  const take = () => health.beginOverloadTrial('alpha', 'fixture', owner);
  health.recordFailure('alpha', 'fixture', { reason: 'overload' });
  clock += 60_000;
  assert.equal(health.beginOverloadTrial('alpha', 'different', owner), null);
  assert.equal(health.beginOverloadTrial('alpha', 'fixture', identity(betaId)), null);
  const probe = health.beginProbe('alpha', 'fixture');
  assert.equal(take(), null);
  probe(null, false);
  const trial = take();
  assert.equal(trial.beforeSend(), true);
  health.recordFailure(betaId, 'fixture', { reason: 'rate' });
  assert.equal(trial(null, true), false);
  assert.equal(take(), null);
  assert.deepEqual(health.snapshot().map(fault => fault.reason), ['overload', 'rate']);
});

test('a stalled real trial closes its socket and backs off without replay', { timeout: 5000 }, async t => {
  const now = () => 1000;
  const health = createHealth({ now, identity });
  const closed = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const f = await fixture(t, {
    ...automatic, now, health, trialIdleTimeoutMs: 100, onRequest: settled.resolve,
    reply(res) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n');
      res.once('close', closed.resolve);
    },
  });
  health.recordFailure('alpha', 'fixture', { reason: 'connection', until: now() });
  const result = await f.send({ key: 'pool' });
  await assert.rejects(result.text(), error => error.name !== 'TimeoutError');
  // The two sockets close independently. Observe settlement, not event-loop timing.
  const [, record] = await Promise.all([closed.promise, settled.promise]);
  assert.equal(record.success, false);
  assert.equal(record.retried, false);
  assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
  const [fault] = health.snapshot();
  assert.equal(fault.probing, false);
  assert.equal(fault.until, 121000);
});

test('transient recovery waits for the entire group, then confirms only the requested model', async t => {
  let clock = 1000;
  const now = () => clock;
  const health = createHealth({ identity, now });
  const f = await fixture(t, { health, now });
  health.recordFailure('alpha', 'fixture', { reason: 'connection', until: 2000 });
  health.recordFailure('alpha', 'fixture', { reason: 'temporary', until: 3000 });
  health.recordFailure('alpha', 'fixture', { reason: 'overload', until: 4000 });
  health.recordFailure('alpha', 'other', { reason: 'overload', until: 8000 });
  clock = 3999;
  assert.equal((await f.send()).status, 503);
  assert.equal(f.calls.length, 0);
  clock++;
  assert.equal(await (await f.send()).text(), sse);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha']);
  assert.deepEqual(health.snapshot().map(fault => fault.model), ['other']);
});

test('transient recovery keeps a new 429 until a later real domain trial, without replay', async t => {
  let clock = 1000;
  const now = () => clock;
  const health = createHealth({ identity, now });
  const f = await fixture(t, { ...automatic, health, now });
  health.recordFailure('alpha', 'fixture', { reason: 'connection', until: clock });
  f.status(429);
  assert.equal((await f.send()).status, 429);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha']);
  assert.deepEqual(health.snapshot().map(fault => [fault.reason, fault.until]), [
    ['connection', 121000], ['rate', 31000],
  ]);
  f.status(200);
  clock = 121000;
  assert.equal(health.beginTransientTrial('alpha', 'fixture', identity('alpha')), null);
  assert.equal(await (await f.send()).text(), sse);
  assert.deepEqual(f.calls.map(call => call.id), ['alpha', 'alpha']);
  assert.deepEqual(health.snapshot(), []);
});

test('unclassified 503 honors valid header deadlines without inferring replay', () => {
  const headers = { 'retry-after': '700', 'retry-after-ms': '800001' };
  const temporary = failureOf(503, null, headers, 1000);
  assert.deepEqual(temporary, { reason: 'temporary', until: 801001, replay: false });
  assert.equal(failureOf(503, overload, headers, 1000).reason, 'overload');
  assert.equal(failureOf(503, null, { 'retry-after': 'bad' }, 1000), null);
  assert.equal(failureOf(500, null, headers, 1000), null);
  assert.equal(failureOf(503, { error: { retry_after: 700 } }, {}, 1000), null);
  const health = createHealth({ now: () => 1000, identity });
  health.recordFailure('alpha', 'fixture', { reason: 'temporary', until: 1000 });
  const finish = health.beginTransientTrial('alpha', 'fixture', identity('alpha'));
  assert.equal(finish.beforeSend(), true);
  assert.equal(finish(temporary, false), false);
  assert.equal(health.snapshot()[0].until, 801001);
});

test('transient eligibility rejects ambiguous scopes, unavailable owners and stronger holds', () => {
  for (const reason of ['overload', 'temporary', 'connection']) {
    assert.equal(isTransientFault({ reason, model: null }), reason === 'connection');
    assert.equal(isTransientFault({ reason, model: 'fixture' }), reason !== 'connection');
  }
  const owner = identity('alpha');
  let current = owner;
  const health = createHealth({ now: () => 1000, identity: () => current });
  health.recordFailure('alpha', 'fixture', { reason: 'connection', until: 1000 });
  const take = () => health.beginTransientTrial('alpha', 'fixture', owner);
  assert.equal(health.beginTransientTrial('alpha', null, owner), null);
  assert.equal(health.beginTransientTrial('alpha', 'fixture', null), null);
  assert.equal(health.beginOverloadTrial('alpha', 'fixture', owner), null);
  const lease = health.beginProbe('alpha', 'fixture');
  assert.equal(take(), null);
  lease(null, false);
  const finish = take();
  current = null;
  assert.equal(finish.beforeSend(), false);
  assert.equal(finish(null, true), false);
  assert.equal(take(), null);
  current = owner;
  assert.equal(health.snapshot()[0].until, 1000);
  const sent = take();
  assert.equal(sent.beforeSend(), true);
  current = identity(betaId);
  assert.equal(sent.current(), false);
  assert.equal(sent(null, true), false);
  current = owner;
  assert.equal(health.snapshot().length, 1);
  for (const fault of [{ reason: 'quality' }, { reason: 'model', detail: 'model_not_found' },
    { reason: 'model' }, { reason: 'auth' }, { reason: 'quota' }]) {
    let clock = 1000;
    const blocked = createHealth({ identity, now: () => clock });
    blocked.recordFailure('alpha', 'fixture', fault);
    blocked.recordFailure('alpha', 'fixture', { reason: 'connection' });
    clock += 100_000;
    assert.equal(blocked.beginTransientTrial('alpha', 'fixture', owner), null);
    assert.equal(blocked.beginTrial('alpha', 'fixture'), null);
  }
});

test('transient reservations cross process boundaries and only dispatch incurs crash backoff', t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-transient-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = 1000;
  const open = () => createHealth({ root, now: () => clock, identity });
  const take = () => open().beginTransientTrial('alpha', 'fixture', identity('alpha'));
  const child = action => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createHealth } from '${new URL('./health.mjs', import.meta.url).href}';
    const identity = () => '1'.repeat(64);
    const health = createHealth({ root: process.argv[1], identity, now: () => 1000 });
    const finish = health.beginTransientTrial('alpha', 'fixture', identity());
    console.log(!finish ? 'blocked' : process.argv[2] === 'send' && finish.beforeSend()
      ? 'sent' : 'reserved');
  `, root, action], { encoding: 'utf8', timeout: 5000 }).trim();
  for (const reason of ['connection', 'temporary', 'overload']) {
    open().recordFailure('alpha', 'fixture', { reason, until: clock });
  }
  const first = take();
  assert.equal(child('reserve'), 'blocked');
  assert.equal(open().beginProbe('alpha', 'different'), null);
  assert.ok(open().snapshot().every(f => f.probing));
  assert.deepEqual(healthStore(root).read().filter(f => f.trial).map(f => f.reason), ['overload']);
  assert.equal(first(null, false), false);
  assert.equal(child('reserve'), 'reserved');
  assert.equal(child('send'), 'sent');
  assert.equal(take(), null);
  assert.ok(open().snapshot().every(f => !f.probing && f.until === 121000));
  clock = 121000;
  const next = take();
  assert.equal(next.beforeSend(), true);
  assert.equal(next(null, true), true);
  assert.deepEqual(open().snapshot(), []);
});

test('transient backoff is bounded, single use and counted from settlement', () => {
  let clock = 1000;
  const health = createHealth({ identity, now: () => clock });
  const take = () => health.beginTransientTrial('alpha', 'fixture', identity('alpha'));
  health.recordFailure('alpha', 'fixture', { reason: 'connection', until: clock });
  for (const seconds of [120, 240, 480, 600, 600]) {
    const finish = take();
    assert.equal(finish.beforeSend(), true);
    assert.equal(finish.beforeSend(), false);
    clock += 700_000;
    assert.equal(take(), null);
    assert.equal(finish(null, false), false);
    assert.equal(finish(null, true), false);
    clock += seconds * 1000;
    assert.equal(health.snapshot()[0].until, clock);
  }
});

test('an expired probe cannot replace a newer transient trial, but a late 429 still blocks', () => {
  for (const reason of ['connection', 'rate']) {
    let clock = 1000;
    const health = createHealth({ identity, now: () => clock });
    health.recordFailure('alpha', 'fixture', { reason: 'connection', until: clock });
    const stale = health.beginProbe('alpha', 'fixture');
    clock += 60_000;
    const next = health.beginTransientTrial('alpha', 'fixture', identity('alpha'));
    assert.equal(next.beforeSend(), true);
    stale({ reason, until: 999999 }, false);
    assert.equal(next.current(), reason !== 'rate');
    assert.equal(next(null, true), reason !== 'rate');
    assert.deepEqual(health.snapshot().map(f => f.reason), reason === 'rate' ? ['connection', 'rate'] : []);
  }
});

test('a model conflict in an early SSE frame or an image response cannot confirm a trial', () => {
  const observe = (protocol, type, data) => {
    const trial = { model: 'fixture', choices: 1 };
    const reader = observeBody(protocol, type, undefined, Date.now, null, null, null, trial);
    reader.push(Buffer.from(data));
    reader.end();
    return reader.state.trialCompleted;
  };
  const created = 'data: {"type":"response.created","response":{"id":"resp_fixture","model":"other"}}\n\n';
  const terminal = sse.replace('"status":"completed"', '"model":"fixture","status":"completed"');
  assert.equal(observe('responses', 'text/event-stream', terminal), true);
  assert.equal(observe('responses', 'text/event-stream', created + terminal), false);
  for (const model of ['other', 'not a valid model', 'fixture']) {
    const json = JSON.stringify({ model, data: [{ b64_json: 'AA' }] });
    assert.equal(observe('images', 'application/json', json), model === 'fixture');
  }
});

test('an insufficient quota rejection cannot be released by a timer, probe or mixed trial', () => {
  const billing = failureOf(429, { error: { code: 'insufficient_quota' } },
    { 'retry-after': '60' }, 1000);
  for (const hold of [billing, { reason: 'quota', shared: true, until: 61_000 }]) {
    let clock = 1000;
    const health = createHealth({ now: () => clock, identity });
    health.recordFailure('alpha', 'fixture', hold);
    clock += 60_000;
    assert.equal(health.beginProbe('alpha', 'fixture'), null);
    health.recordFailure('alpha', 'fixture', { reason: 'connection', until: clock });
    assert.equal(health.beginTrial('alpha', 'fixture'), null);
    assert.equal(health.beginTransientTrial('alpha', 'fixture', identity('alpha')), null);
    assert.equal(health.trialAccounts().size, 0);
    assert.ok(health.snapshot().some(f => f.reason === 'quota' && f.shared));
  }
});

test('a new peer limit vetoes clearance, not independent same-owner rejection evidence', () => {
  for (const status of [403, 503]) {
    let clock = 1000;
    const health = createHealth({ now: () => clock, identity });
    health.recordFailure('alpha', 'fixture', { reason: 'overload', until: clock });
    const finish = health.beginTransientTrial('alpha', 'fixture', identity('alpha'));
    assert.ok(finish.beforeSend());
    health.recordFailure(betaId, 'fixture', { reason: 'rate', until: clock });
    const failure = failureOf(status, null, { 'retry-after': '900' }, clock);
    assert.equal(finish(failure, false), false);
    const peer = health.beginTrial(betaId, 'fixture');
    assert.ok(peer.beforeSend());
    assert.ok(peer(null, true));
    clock += 120_000;
    assert.equal(health.beginTransientTrial('alpha', 'fixture', identity('alpha')), null);
    const evidence = health.snapshot().find(f => f.reason === failure.reason);
    assert.equal(evidence?.until, status === 403 ? null : 901000);
    assert.equal(health.allowed('alpha', 'other'), true);
  }
});

test('a temporary 503 without a model waits, then needs a named real trial', () => {
  let clock = 1000;
  const health = createHealth({ identity, now: () => clock });
  const failure = failureOf(503, null, { 'retry-after': '90' }, clock);
  health.acquire('alpha', null, true)(failure, false);
  const take = name => health.beginTransientTrial('alpha', name, identity('alpha'));
  assert.equal(take('fixture'), null);
  clock += 90_000;
  assert.equal(take(null), null);
  assert.equal(health.beginTransientTrial('alpha', 'fixture', identity('alpha'), {
    background: true,
  }), null);
  const finish = take('fixture');
  assert.ok(finish);
  assert.ok(finish.beforeSend());
  assert.ok(finish(null, true));
  assert.equal(health.allowed('alpha', 'fixture'), true);
});

test('transient stale success and failure cannot replace newer holds', () => {
  for (const failure of [null, { reason: 'temporary', until: 999999 }]) {
    const health = createHealth({ identity, now: () => 1000 });
    const take = () => health.beginTransientTrial('alpha', 'fixture', identity('alpha'));
    health.recordFailure('alpha', 'fixture', { reason: 'temporary', until: 1000 });
    const stale = take();
    assert.equal(stale.beforeSend(), true);
    health.recordFailure('alpha', 'fixture', { reason: 'temporary', until: 400000 });
    assert.equal(stale.current(), false);
    assert.equal(stale(failure, !failure), false);
    assert.equal(health.snapshot()[0].until, 400000);
    assert.equal(health.snapshot()[0].probing, false);
  }
});

test('transient trial excludes only independently proven peer quota and rechecks that proof', t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-transient-quota-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const health = createHealth({ root, identity, now: () => 1000 });
  const take = scopeQuota => health.beginTransientTrial('alpha', 'fixture', identity('alpha'),
    { scopeQuota });
  health.recordFailure('alpha', 'fixture', { reason: 'connection', until: 1000 });
  health.recordFailure(betaId, 'fixture', { reason: 'quota' });
  assert.equal(take(true), null);
  const quota = quotaAvailability(root);
  assert.ok(quota.record(betaId, identity(betaId), { limitReached: true }, 100, 200));
  assert.equal(take(false), null);
  const finish = take(true);
  assert.equal(finish.current(), true);
  assert.ok(quota.record(betaId, identity(betaId), { primary: { usedPercent: 1 } }, 300, 400));
  assert.equal(finish.beforeSend(), false);
  assert.equal(finish(null, false), false);
  assert.equal(take(true), null);
  assert.ok(quota.record(betaId, identity(betaId), { limitReached: true }, 500, 600));
  const next = take(true);
  assert.equal(next.beforeSend(), true);
  assert.equal(next(null, true), true);
  assert.deepEqual(health.snapshot().map(f => f.id), [betaId]);
});

test('a peer quota proven account-only cannot strand a due domain trial', async t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-domain-quota-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = () => 1000;
  const health = createHealth({ root, identity, now });
  const f = await fixture(t, { root, now, health, persistBindings: true, ...pooled });
  health.recordFailure('alpha', 'fixture', { reason: 'rate', until: now() });
  health.recordFailure('alpha', 'fixture', { reason: 'connection', until: now() });
  health.recordFailure(betaId, 'fixture', { reason: 'quota', until: 500000 });
  assert.equal((await f.send({ key: 'pool' })).status, 429);
  assert.equal(f.calls.length, 0);
  const quota = quotaAvailability(root);
  assert.ok(quota.record(betaId, identity(betaId), { limitReached: true }, 200, 300));
  assert.equal(await (await f.send({ key: 'pool' })).text(), sse);
  assert.deepEqual(f.calls.map(r => r.id), ['alpha']);
  assert.deepEqual(health.snapshot().map(r => r.reason), ['quota']);
  assert.equal(quota.snapshot().get(betaId).get(identity(betaId)), true);
});

test('mixed domain trial rejects a new domain before and after dispatch, even when already due', () => {
  for (const sent of [false, true]) {
    const health = createHealth({ identity, now: () => 1000 });
    health.recordFailure('alpha', 'fixture', { reason: 'connection', until: 1000 });
    const publish = health.beginLimit('alpha', 'fixture', { reason: 'rate', until: 1000 });
    assert.equal(health.beginTrial('alpha', 'fixture'), null);
    const expected = { id: 'alpha', owner: identity('alpha'), model: 'fixture', version: publish() };
    assert.equal(health.beginTrial('alpha', 'fixture', { ...expected, version: 'stale' }), null);
    const finish = health.beginTrial('alpha', 'fixture', expected);
    if (sent) {
      assert.equal(finish.beforeSend(), true);
    }
    health.recordFailure(betaId, 'fixture', { reason: 'rate', until: 1000 });
    assert.equal(finish.current(), false);
    assert.equal(finish.beforeSend(), false);
    assert.equal(finish(null, true), false);
    assert.deepEqual(health.snapshot().map(f => [f.reason, f.until]), [
      ['connection', sent ? 121000 : 1000], ['rate', 1000], ['rate', 1000],
    ]);
  }
});

test('abandoned pending rate needs a real same-account trial after its deadline', t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-transient-abandoned-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createHealth } from '${new URL('./health.mjs', import.meta.url).href}';
    const health = createHealth({ root: process.argv[1], identity: () => '1'.repeat(64), now: () => 0 });
    health.beginLimit('alpha', 'fixture', { reason: 'rate', until: 2000 });
  `, root], { timeout: 5000 });
  let clock = 1000;
  const health = createHealth({ root, identity, now: () => clock });
  health.recordFailure('alpha', 'fixture', { reason: 'connection', until: clock });
  assert.equal(health.beginTrial('alpha', 'fixture'), null);
  clock = 2000;
  assert.equal(health.beginTransientTrial('alpha', 'fixture', identity('alpha')), null);
  const finish = health.beginTrial('alpha', 'fixture');
  assert.equal(finish.beforeSend(), true);
  assert.equal(finish(null, true), true);
  assert.deepEqual(health.snapshot(), []);
});

test('mixed domain trial pairs missing model only with the original sole rate', () => {
  let clock = 1000;
  const health = createHealth({ identity, now: () => clock });
  health.recordFailure('alpha', 'fixture', { reason: 'temporary', until: clock });
  health.recordFailure('alpha', 'fixture', { reason: 'rate', until: clock });
  const finish = health.beginTrial('alpha', 'fixture');
  assert.equal(finish.beforeSend(), true);
  finish({ reason: 'model', detail: 'model_not_found' }, false);
  clock += 120000;
  assert.ok(health.snapshot().find(f => f.reason === 'model').pairedRate);
  assert.equal(health.beginTrial('alpha', 'fixture'), null);
  assert.equal(health.beginTransientTrial('alpha', 'fixture', identity('alpha')), null);
  health.recordFailure('alpha', 'fixture', { reason: 'rate', until: clock });
  assert.equal(health.snapshot().find(f => f.reason === 'model').pairedRate, undefined);
  assert.equal(health.beginProbe('alpha', 'fixture', { missing: true, requireModelFault: true }), null);
});

test('wrapped overload retries three times total, expired credentials switch immediately', async t => {
  for (const [status, error, attempts] of [
    [503, { code: 'internal_server_error', message: 'auth_unavailable: no auth available (last upstream error: server_is_overloaded: busy)' }, 3],
    [401, { code: 'token_expired' }, 1],
  ]) {
    const f = await fixture(t, { ...automatic, reply(res, id) {
      if (id !== 'alpha') return complete(res);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
    } });
    assert.equal(await (await f.send({ key: 'pool' })).text(), sse);
    assert.deepEqual(f.calls.map(c => c.id), [...Array(attempts).fill('alpha'), betaId]);
    assert.deepEqual(f.results.map(r => r.status), [...Array(attempts).fill(status), 200]);
  }
});

test('explicit quota and model denials are not replayed even with failover enabled', async t => {
  for (const [status, error] of [
    [429, { type: 'usage_limit_reached', resets_in_seconds: 120 }],
    [403, { code: 'model_access_denied' }],
  ]) {
    const f = await fixture(t, { ...automatic, now: () => 1000, reply(res, id) {
      if (id !== 'alpha') return complete(res);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
    } });
    const denied = await f.send({ key: 'pool' });
    assert.equal(denied.status, status);
    assert.deepEqual(await denied.json(), { error });
    assert.deepEqual(f.calls.map(c => c.id), ['alpha']);
    if (status === 429) {
      assert.equal(denied.headers.get('retry-after'), '120');
      const next = await f.send({ key: 'pool', body: '{"model":"other"}' });
      assert.equal(next.status, 429);
      assert.equal(f.calls.length, 1);
    }
  }
});

test('ambiguous failures, fixed credentials and server-bound continuations never replay', async t => {
  for (const [payload, options] of [[{ error: { message: 'unknown' } }, { key: 'pool' }],
    [overload, {}], [overload, { key: 'pool', body: '{"model":"sol","conversation":"existing"}' }]]) {
    let prime = Boolean(options.body);
    const f = await fixture(t, { ...automatic, reply(res) {
      if (prime) return complete(res);
      res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    } });
    if (prime) {
      const start = await f.send({ key: 'pool', headers: { 'thread-id': 'existing' }, body: '{"model":"sol","input":"start"}' });
      assert.equal(await start.text(), sse);
      prime = false;
    }
    const response = await f.send(options);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), payload);
    assert.deepEqual(f.calls.map(c => c.id), options.body ? ['alpha', 'alpha'] : ['alpha']);
  }
});

test('a streamed error cools subsequent calls without replaying partial output', async t => {
  const health = createHealth({ identity });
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
  const health = createHealth({ identity, now: () => time });
  const take = () => health.acquire('a', 'sol', true, true);
  const old = take();
  take()({ reason: 'overload' }, false);
  old(null, true);
  for (const seconds of [60, 120, 240, 480, 600, 600]) {
    assert.equal(health.snapshot()[0].until, time + seconds * 1000);
    assert.equal(take(), null);
    assert.equal(health.beginProbe('a', 'sol'), null);
    time += seconds * 1000;
    const release = health.beginProbe('a', 'sol');
    assert.equal(health.beginProbe('a', 'sol'), null);
    assert.equal(take(), null);
    release({ reason: 'overload' }, false);
  }
  time += 600000;
  assert.equal(health.beginProbe('a', 'sol')(null, false), false);
  assert.equal(take(), null);
  assert.equal(health.beginProbe('a', 'sol')(null, true), true);
  assert.deepEqual(health.snapshot(), []);
});

test('auth waits for a changed credential, and quota honors its explicit reset', () => {
  let token = 'first';
  const health = createHealth({ identity, now: () => 1000, credential: () => token });
  const take = () => health.acquire('a', 'sol', true, true);
  take()({ reason: 'auth' }, false);
  assert.equal(take(), null);
  assert.ok(!JSON.stringify(health.snapshot()).includes(token));
  assert.equal(health.beginProbe('a', 'sol'), null);
  token = 'second';
  assert.equal(take(), null);
  assert.equal(health.beginProbe('a', 'sol')(null, true), true);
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
  let expired = false;
  const f = await fixture(t, { ...automatic, root, reply(res, id) {
    if (expired && id === 'alpha') return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"code":"token_expired"}}');
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse.replace('resp_fixture', 'bound'));
  } });
  const send=async (body=responseBody)=>{const r=await f.send({key:'pool',body});await r.text();return r.status};
  assert.equal(await send(),200);
  const rule={enabled:false,priority:'normal',limit:null,color:'gray'};
  const tag=changeTags(root,{action:'tag-create',name:'等待',rule},Error).tags[0].id;
  const move=(tag,ids)=>changeTags(root,{action:'tag-move',tag,ids},Error);
  move(tag,['alpha']);
  assert.equal(await send(JSON.stringify({...JSON.parse(responseBody),previous_response_id:'bound'})),503);
  assert.equal(f.calls.length,1);
  move('', ['alpha']); move(tag,[betaId]); expired = true;
  assert.equal(await send(),401);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','alpha']);
  move('', [betaId]);
  assert.equal(await send(),200);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','alpha',betaId]);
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
  const send = async (headers={}) => assert.equal(await (await f.send({key:'pool',headers,body:'{"input":"full"}'})).text(),sse);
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

test('new chats avoid forecast depletion, existing chats move only at low headroom, opaque turns stay pinned',async t=>{
  let risk=false,urgent=false,left=100;
  const records=[];
  const f=await fixture(t,{...pooled,onRequest:r=>records.push(r),quotaHint:r=>r.id==='alpha'?left:80,
    quotaForecast:r=>r.id==='alpha'?{risk,urgent}:null});
  const send=async (id,opaque=false)=>{
    const res=await f.send({key:'pool',headers:{'thread-id':id,...(opaque?{'x-codex-turn-state':'state'}:{})},body:'{"input":"full"}'});
    assert.equal(await res.text(),sse);
  };
  await send('A'); risk=true; left=12; await send('B'); await send('A');
  urgent=true; await send('A');
  left=1; await send('A',true); await send('A');
  risk=urgent=false; left=100; await send('A');
  assert.deepEqual(f.calls.map(c=>c.id),['alpha',betaId,'alpha','alpha','alpha',betaId,betaId]);
  assert.deepEqual(records.map(r=>r.routeReason),['new','reserve','warning','warning','warning','low','stay']);
});

for (const stream of [true,false]) test('previous response follows original owner across restart, stream='+stream,async t=>{
  const root=mkdtempSync(join(tmpdir(),'parent-restart-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const records=[];
  let n=0;
  const options={...automatic,root,persistBindings:true,onRequest:r=>records.push(r),reply(res){
    const response={id:'private-response-'+(++n),status:'completed',output};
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

test('bound task at concurrency limit retries locally without spilling to a second account',async t=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const f=await fixture(t,{...pooled,reply:async res=>{await gate;complete(res);}});
  try {
    const calls=Array.from({length:Number(process.env.UMA_ACCOUNT_MAX_CONCURRENT ?? 2)},()=>f.send({key:'pool'}));
    for(let i=0;i<100 && f.calls.length<calls.length;i++) await new Promise(r=>setTimeout(r,5));
    assert.equal(f.calls.length,calls.length);
    const denied=await f.send({key:'pool'});
    assert.equal(denied.status,503);
    assert.equal((await denied.json()).error.code,'task_busy');
    assert.ok(f.calls.every(c=>c.id==='alpha'));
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

test('manual recovery probes one due model at a time while account limits still apply', () => {
  let time = 1000;
  const health = createHealth({ identity, now: () => time });
  const take = () => health.acquire('a', 'astra', true);
  const probe = () => health.beginProbe('a', 'astra', { requireModelFault: true });
  take()({ reason: 'overload' }, false);
  assert.equal(take(), null);
  assert.equal(probe(), null);
  time += 60000;
  const first = probe();
  assert.equal(probe(), null);
  assert.equal(first(null, false), false);
  assert.equal(take(), null);
  assert.equal(probe()(null, true), true);
  assert.deepEqual(health.snapshot(), []);
  const quota = take();
  take()({ reason: 'overload' }, false);
  quota({ reason: 'quota' }, false);
  time += 60000;
  assert.equal(probe(), null);
  assert.equal(take(), null);
});

test('explicit overload deadline protects the model but does not strand a movable task', async t => {
  let busy = false;
  const f = await fixture(t, { ...automatic, reply(res, id) {
    if (busy && id === 'alpha') return res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify(overload));
    complete(res);
  } });
  const send = name => f.send({ key:'pool', headers:{'thread-id':name}, body:'{"model":"sol","input":"hello"}' });
  for (const name of ['one','two']) assert.equal(await (await send(name)).text(), sse);
  busy = true;
  for (const name of ['one','two','one']) assert.equal(await (await send(name)).text(), sse);
  assert.deepEqual(f.calls.map(c=>c.id), ['alpha','alpha','alpha',betaId,betaId,betaId]);
});

test('model cooldown is not a rate gate for a second bound task', async t => {
  let busy = false;
  const f = await fixture(t, { ...automatic, now: () => 1000, reply(res, id) {
    if (busy && id === 'alpha') return res.writeHead(503, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { code: 'model_cooldown', retry_after_seconds: 90 } }));
    complete(res);
  } });
  const send = name => f.send({ key: 'pool', headers: { 'x-session-id': name }, body: '{"model":"sol","input":"hello"}' });
  for (const name of ['one', 'two']) assert.equal(await (await send(name)).text(), sse);
  busy = true;
  f.rows[1].enabled = false;
  const blocked = await send('one');
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get('retry-after'), '90');
  await blocked.text();
  f.rows[1].enabled = true;
  for (const name of ['two', 'one']) assert.equal(await (await send(name)).text(), sse);
  assert.deepEqual(f.calls.map(c => c.id), ['alpha', 'alpha', 'alpha', betaId, betaId]);
});

test('pinned overload keeps its owner and cooldown while portable work can move', async t => {
  let busy = false;
  const f = await fixture(t, { ...automatic, reply(res, id) {
    if (busy && id === 'alpha') return res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify(overload));
    complete(res);
  } });
  const send = name => f.send({ key:'pool', headers:{'thread-id':name}, body:'{"model":"sol","input":"hello"}' });
  for (const name of ['one','two']) await (await send(name)).text();
  busy = true;
  const pinned = () => f.send({key:'pool',body:'{"model":"sol","conversation":"one"}'});
  assert.equal((await pinned()).status,502);
  const denied = await pinned();
  assert.equal(denied.status,503);
  assert.ok(Number(denied.headers.get('retry-after')) > 0);
  assert.equal(await (await send('two')).text(),sse);
  assert.deepEqual(f.calls.map(c=>c.id), ['alpha','alpha','alpha',betaId]);
});

// Historical development coverage, using the current loopback fixture.
const fixtureIdentity = identity;

test('Responses forwards only the supplied protocol headers and safe response state', async t => {
  const observed = [];
  const f = await fixture(t, { reply(res, id, headers) {
    observed.push(headers);
    res.writeHead(200, { 'x-codex-turn-state': 'next-turn', 'x-models-etag': 'models',
      'x-codex-safety-buffering-enabled': 'true', 'set-cookie': 'private=1', authorization: 'secret',
      'connection': 'X-Request-Id, Retry-After', 'x-request-id': 'local', 'retry-after': '4' });
    res.end();
  } });
  const body = '{ "meta":9007199254740993,"input":"工具" }';
  const extra = { originator: 'fixture-client', 'user-agent': 'test-client/1', 'session-id': 'session',
    'thread-id': 'thread', 'x-codex-turn-state': 'prev-turn', 'x-codex-turn-metadata': '{"turn_id":"1"}' };
  await (await f.send({headers:{'thread-id':'thread'},body:'{"input":"start"}'})).text();
  for (const supplied of [true, false]) {
    const req = request(f.base + '/v1/responses', { method: 'POST', headers: {
      'content-type': 'application/json', authorization: `Bearer ${clientKey('alpha', keyA)}`,
      ...(supplied ? extra : {}), 'connection': 'X-Codex-Window-Id, Version', 'version': 'private',
      'x-codex-window-id': 'local', cookie: 'private=1', 'chatgpt-account-id': 'foreign', 'x-api-key': 'secret',
    } });
    const reply = once(req, 'response');
    req.end(body);
    const [res] = await reply;
    for await (const _ of res) { /* drain */ }
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['x-codex-turn-state'], 'next-turn');
    assert.equal(res.headers['x-models-etag'], 'models');
    assert.equal(res.headers['x-codex-safety-buffering-enabled'], 'true');
    for (const name of ['set-cookie', 'authorization', 'x-request-id', 'retry-after']) assert.equal(res.headers[name], undefined);
    const headers = observed.at(-1);
    assert.equal(headers.authorization, `Bearer ${keyA}`);
    for (const name of ['cookie', 'x-api-key', 'chatgpt-account-id', 'version', 'x-codex-window-id']) assert.equal(headers[name], undefined);
    for (const [name, value] of Object.entries(extra)) {
      assert.equal(headers[name], supplied ? value : undefined);
    }
    assert.equal(f.calls.at(-1).body, body);
  }
});

test('Responses session and thread headers pin requests even without an explicit cache key', async t => {
  for (const name of ['session-id', 'thread-id']) {
    const f = await fixture(t, pooled);
    const send = id => f.send({ key: 'pool', body: '{}', headers: { [name]: id } });
    await (await send('one')).text();
    f.rows[0].enabled = false;
    await (await send('two')).text();
    f.rows[0].enabled = true;
    await (await send('one')).text();
    f.rows[0].enabled = false;
    assert.equal((await send('one')).status, 503);
    assert.deepEqual(f.calls.map(c => c.id), ['alpha', betaId, 'alpha']);
    assert.ok(f.calls.every(c => c.body === '{}'));
  }
});

test('a first Responses session or opaque turn rejection is not replayed to another account', async t => {
  for (const headers of [{ 'session-id': 'new' }, { 'x-codex-turn-state': 'opaque' }]) {
    const f = await fixture(t, pooled);
    if (headers['x-codex-turn-state']) {
      headers['thread-id']='known-turn';
      await (await f.send({ key:'pool',headers:{'thread-id':'known-turn'},body:'{"input":"start"}'})).text();
    }
    const before=f.calls.length;
    f.status(429);
    const res = await f.send({ key: 'pool', headers, body: '{}' });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '30');
    assert.deepEqual(f.calls.slice(before).map(c => c.id), ['alpha']);
  }
});

for (const validReads of [0,1]) test(`候选身份在${validReads?'派发':'初选'}时不可读，不重发也不改写可信任务`,async t=>{
  let altReads=0;
  const root=mkdtempSync(join(tmpdir(),'uma-retry-owner-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const records=[];
  const f=await fixture(t,{...automatic,root,persistBindings:true,identity:id=>id==='alpha'||++altReads<=validReads?fixtureIdentity(id):null,
    onRequest:r=>records.push(r),reply:res=>res.writeHead(502,{'content-type':'application/json'}).end(JSON.stringify(overload))});
  const res=await f.send({key:'pool',headers:{'thread-id':'fixture-retry'},body:'{"model":"sol","input":"text"}'});
  assert.equal(res.status,503);
  assert.equal((await res.json()).error.code,'identity_unavailable');
  assert.equal(records.at(-1).routeReason,'owner_unavailable');
  assert.deepEqual(f.calls.map(r=>r.id),['alpha']);
  const db=new DatabaseSync(join(root,'task-bindings.sqlite'),{readOnly:true});
  try { assert.deepEqual({...db.prepare("SELECT account,owner FROM bindings WHERE kind='task'").get()},{account:'alpha',owner:fixtureIdentity('alpha')}); }
  finally { db.close(); }
});

test('转发前身份已不可读时不发送请求',async t=>{
  const root=mkdtempSync(join(tmpdir(),'uma-commit-owner-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let reads=0;
  const f=await fixture(t,{...pooled,root,persistBindings:true,identity:id=>++reads===1?fixtureIdentity(id):null});
  const res=await f.send({key:'pool',headers:{'thread-id':'fixture-initial'},body:'{"input":"start"}'});
  assert.equal(res.status,503);
  assert.equal((await res.json()).error.code,'identity_unavailable');
  assert.equal(f.calls.length,0);
  const db=new DatabaseSync(join(root,'task-bindings.sqlite'),{readOnly:true});
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bindings').get().n,0); } finally { db.close(); }
});

test('显式新会话不得认领不透明引用，两种协议零转发、零新绑定',async t=>{
  const root=mkdtempSync(join(tmpdir(),'uma-opaque-owner-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const f=await fixture(t,{...pooled,root,persistBindings:true});
  for (const [body,headers={}] of [
    [{input:'continue'},{'x-codex-turn-state':'old'}], [{conversation:'old',input:'continue'}],
    [{input:[{type:'item_reference',id:'old'}]}], [{input:[{type:'reasoning',encrypted_content:'old'}]}],
    [{input:[{role:'user',content:[{type:'input_file',file_id:'old'}]}]}],
    [{messages:[{role:'assistant',audio:{id:'old'},content:'continue'}]}],
    ...[{type:'code_interpreter',container:'old'},{type:'code_interpreter',container:{type:'auto',file_ids:['old']}},
      {type:'file_search',vector_store_ids:['old']}].map(tool=>[{input:'continue',tools:[tool]}]),
  ]) {
    const res=await f.send({key:'pool',path:body.messages?'/v1/chat/completions':'/v1/responses',headers:{'x-session-id':'new',...headers},body:JSON.stringify(body)});
    assert.equal(res.status,409);
    assert.equal((await res.json()).error.code,'unknown_response_owner');
  }
  assert.equal(f.calls.length,0);
  const db=new DatabaseSync(join(root,'task-bindings.sqlite'),{readOnly:true});
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bindings').get().n,0); } finally { db.close(); }
});

test('完整图片与无既有资源的工具定义可独立开始，不依赖旧会话',async t=>{
  const f=await fixture(t,pooled), image='data:image/png;base64,aGVsbG8=';
  for (const [path,body] of [
    ['/v1/responses',{input:[{role:'user',content:[{type:'input_image',image_url:image}]}],tools:[{type:'code_interpreter',container:{type:'auto'}}]}],
    ['/v1/chat/completions',{messages:[{role:'user',content:[{type:'image_url',image_url:{url:image}}]}],tools:[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}]}],
  ]) {
    const text=JSON.stringify(body), res=await f.send({key:'pool',path,body:text});
    assert.equal(res.status,200); await res.text();
    assert.equal(f.calls.at(-1).body,text);
  }
});

test('account RPM rejects the chosen account without trying its idle neighbor', async t => {
  const policy = createPolicy({config:{accountRpm:1}});
  const f = await fixture(t,{...automatic,policy});
  await (await f.send()).text();
  const rejected = await f.send({key:'pool'});
  assert.equal(rejected.status,429);
  assert.equal((await rejected.json()).error.code,'local_rpm_limit');
  assert.deepEqual(f.calls.map(x=>x.id),['alpha']);
});

test('pool, fixed keys and probes spend the same global RPM', async t => {
  const f = await fixture(t,{...automatic,policy:createPolicy({config:{rpm:2,tpm:10000}})});
  const release = f.reserveProbe({id:'alpha',model:'sol',path:'/v1/responses',body:Buffer.from('{"max_output_tokens":10}')});
  assert.equal(typeof release,'function'); release();
  const body='{"max_output_tokens":10}';
  await (await f.send({key:'pool',body})).text();
  assert.equal((await f.send({key:clientKey(betaId,keyB),body})).status,429);
  assert.equal(f.calls.length,1);
});

test('observe allows a single dedicated generation, not pool routing or a second probe', async t => {
  const f = await fixture(t,{...automatic,policy:createPolicy({config:{accounts:{alpha:'observe'},rpm:5,tpm:10000}})});
  const opts={id:'alpha',model:'fixture',path:'/v1/responses',body:Buffer.from('{"max_output_tokens":10}')};
  const release=f.reserveProbe(opts); assert.equal(typeof release,'function');
  assert.equal(f.reserveProbe(opts),null);
  assert.equal((await f.send()).status,429); release();
  assert.equal((await f.send({key:'pool'})).status,503);
  assert.equal((await f.send({key:clientKey(betaId,keyB)})).status,403);
  await (await f.send({body:opts.body.toString()})).text();
  assert.deepEqual(f.calls.map(x=>x.id),['alpha']);
});

test('local TPM reserves the final bytes and all requested outputs without charging a denial', () => {
  const path='/v1/chat/completions', id='alpha', body=Buffer.from('{"max_tokens":4,"n":3}');
  let clock=0; const units=body.length+12;
  const policy=createPolicy({config:{tpm:units,accountTpm:units,rpm:1},now:()=>clock});
  assert.equal(policy.spend({path,id,body:Buffer.from('{}')}).status,400);
  assert.equal(policy.spend({path,id,body:Buffer.from('{"max_tokens":4000}')} ).code,'local_tpm_limit');
  assert.equal(policy.spend({path,id,body}),null);
  assert.equal(policy.spend({path,id:'other',body}).status,429);
  clock=60000; assert.equal(policy.spend({path,id,body}),null);
  assert.throws(()=>createPolicy({config:{accounts:{alpha:'other'}}}));
});

test('quality restriction applies on fixed and alternate routes; a quota hint never breaks affinity', async t => {
  const health=createHealth(); health.quarantine('alpha','fixture');
  let preferBeta=false;
  const f=await fixture(t,{...automatic,health,quotaHint:r=>(r.id===betaId)===preferBeta?90:10});
  assert.equal((await f.send()).status,503);
  await (await f.send({key:'pool'})).text();
  const opts={key:'pool',headers:{'session-id':'one'},body:'{"model":"other"}'};
  f.rows[1].enabled=false;
  await (await f.send(opts)).text(); f.rows[1].enabled=true; preferBeta=true; await (await f.send(opts)).text();
  assert.deepEqual(f.calls.map(x=>x.id),[betaId,'alpha','alpha']);
});

test('quota exhaustion without a reset stays closed for fixed and pool traffic', async t => {
  let time = 1000;
  const now = () => time;
  const f = await fixture(t, {...automatic, now, health:createHealth({now}),
    reply: res => res.writeHead(429, {'content-type':'application/json'}).end('{"error":{"code":"usage_limit_reached"}}')});
  await (await f.send({key:'pool'})).text();
  time += 3_600_000;
  for (const key of ['pool', clientKey('alpha', keyA), clientKey(betaId, keyB)]) {
    const response = await f.send({key});
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error.code, 'upstream_domain_limit');
  }
  assert.equal(f.calls.length, 1);
});

test('two gateway policy instances with the same private root cannot double-spend on restart', t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-budget-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const options = { root, config:{rpm:1}, now:()=>1000 };
  const spend = id => createPolicy(options).spend({id,path:'/v1/models'});
  assert.equal(spend('alpha'),null);
  assert.equal(spend('beta').code,'local_rpm_limit');
  const a = createPolicy({root,config:{accounts:{alpha:'observe'}}});
  const b = createPolicy({root,config:{accounts:{alpha:'observe'}}});
  const release = a.observationSlot('alpha');
  assert.equal(typeof release,'function'); assert.equal(b.observationSlot('alpha'),null);
  release(); b.observationSlot('alpha')();
});


for (const stream of [false,true]) test(`shared quota gate precedes ${stream ? 'SSE end' : '429 body completion'}`, {timeout:5000}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-live-limit-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const health = createHealth({root});
  let open;
  const { promise: published, resolve: marked } = Promise.withResolvers();
  const first = await fixture(t, {...automatic, health:{...health, beginLimit(...args) {
    const refine = health.beginLimit(...args); marked(); return refine;
  }, recordFailure(...args) {
    const ok = health.recordFailure(...args); marked(); return ok;
  }}, reply(res) {
    open = res;
    if (stream) res.writeHead(200, {'content-type':'text/event-stream'}).write('data: {"error":{"code":"rate_limit_exceeded"}}\n\n');
    else res.writeHead(429, {'retry-after':'30','content-type':'application/json'}).write('{');
  }});
  const second = await fixture(t,{...automatic,health:createHealth({root})});
  const pending = first.send({key:'pool'});
  try {
    await published;
    const denied = await second.send({key:clientKey(betaId,keyB)});
    assert.equal(denied.status,429);
    assert.equal((await denied.json()).error.code,'upstream_domain_limit');
    assert.equal(second.calls.length,0);
  } finally {
    open?.end(stream ? '' : '"error":{"code":"usage_limit_reached"}}');
    await (await pending).text();
  }
  assert.deepEqual(createHealth({root}).snapshot().map(fault => fault.reason), [stream ? 'rate' : 'quota']);
});

test('429 body refines its own deadline and preserves a concurrent independent limit', t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-refined-limit-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const options = { root, now: () => 1000, identity: fixtureIdentity };
  const first = createHealth(options);
  const second = createHealth(options);
  const header = failureOf(429, null, {}, 1000);
  const refine = first.beginLimit('alpha', 'fixture', header);
  assert.equal(second.allowed('alpha', 'fixture'), false);
  assert.equal(second.snapshot()[0].until, 61_000);
  const child = execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { createHealth } from ${JSON.stringify(new URL('./health.mjs', import.meta.url).href)};
    const health = createHealth({ root: process.argv[1], now: () => 62_000, identity: () => process.argv[2] });
    console.log(JSON.stringify([health.allowed('alpha', 'fixture'), health.snapshot()[0]?.pending, health.trialAccounts().size]));`,
    root, fixtureIdentity('alpha')], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(child), [false, true, 0]);
  second.recordFailure('alpha', 'fixture', { reason: 'rate', until: 11_000 });
  refine(failureOf(429, { error: { retry_after: 2 } }, {}, 1000));
  assert.equal(second.snapshot()[0].until, 11_000);
  const path = join(root, 'routing-health', 'faults.json');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).rows.map(f => f.count), [2]);

  const later = first.beginLimit('alpha', 'fixture', header);
  later(failureOf(429, { error: { retry_after: 90 } }, {}, 1000));
  assert.equal(second.snapshot()[0].until, 91_000);
  const abort = first.beginLimit(betaId, 'fixture', header);
  abort();
  abort();
  assert.equal(second.snapshot().find(f => f.id === betaId).until, 61_000);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).rows.map(f => f.count), [3, 1]);
});

test('429 body timeout retains the HTTP limit exactly once', async t => {
  const now = () => 1000;
  const health = createHealth({ now });
  const f = await fixture(t, { now, health, responseHeaderTimeoutMs: 1000, reply(res) {
    res.writeHead(429, { 'content-type': 'application/json' }).write('{');
  } });
  const response = await f.send();
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.equal(response.headers.get('x-should-retry'), 'false');
  await response.text();
  assert.deepEqual(health.snapshot().map(f => [f.reason, f.until, f.pending]), [['rate', 61_000, undefined]]);
});

test('probe lease cannot override another account’s longer or indefinite quota hold', async t => {
  let second = {id:betaId,reason:'quota',until:2000,probing:false};
  const health = { ...createHealth(), readSnapshot:() => ({storageOK:true,faults:[
    {id:'alpha',reason:'rate',until:1000,probing:true}, second]}) };
  const f = await fixture(t,{health,now:()=>1000,policy:createPolicy({config:{rpm:1,tpm:1000}})});
  const args = {id:'alpha',model:'fixture',path:'/v1/responses',body:Buffer.from('{"max_output_tokens":10}')};
  assert.equal(f.reserveProbe(args),null);
  second = {...second,until:null}; assert.equal(f.reserveProbe(args),null);
  second = {...second,reason:'model'}; const release = f.reserveProbe(args);
  assert.equal(typeof release,'function'); release();
});

test('unreadable quota snapshot rejects generation and probes even when a later account read would succeed', async t => {
  const health = {...createHealth(),readSnapshot:()=>({storageOK:false,faults:[]})};
  const f = await fixture(t,{...automatic,health,policy:createPolicy({config:{rpm:1,tpm:1000}})});
  const denied = await f.send({key:'pool'});
  assert.equal(denied.status,503); assert.equal((await denied.json()).error.code,'health_store_unavailable');
  assert.equal(f.reserveProbe({id:'alpha',model:'fixture',path:'/v1/responses',body:Buffer.from('{"max_output_tokens":10}')}),null);
  assert.equal(f.calls.length,0);
});

test('1% remaining moves a portable task before dispatch, but preserves remote turn affinity', async t => {
  let left = 90;
  const f = await fixture(t, {...pooled, quotaHint:r=>r.id==='alpha'?left:80});
  async function send(pinned=false) {
    const res=await f.send({key:'pool',headers:{'thread-id':'near-empty',...(pinned?{'x-codex-turn-state':'state'}:{})},body:'{"input":"full"}'});
    assert.equal(await res.text(),sse);
  }
  await send(); left=1; await send(true); await send(); await send();
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','alpha',betaId,betaId]);
});

test('manual recovery through the resident socket respects cooldown, checks the answer and never switches accounts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'recover-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let time = 1000;
  const now = () => time;
  const health = createHealth({ root, now });
  health.recordFailure('alpha', 'sol', { reason: 'overload', until: 2000 });
  health.recordFailure('alpha', 'other', { reason: 'overload', until: 2000 });
  let answer = '4';
  const f = await fixture(t, { root, now, health, policy: createPolicy({ config: {} }), reply(res) {
    if (!answer) {
      res.writeHead(502, { 'retry-after': '345' });
      return res.end(JSON.stringify({ error: { code: 'server_is_overloaded' } }));
    }
    res.end(JSON.stringify({ model: 'sol', status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] },
    ] }));
  } });
  const socket = await serveRecovery(root, f.recoverModel);
  t.after(() => socket.close());
  const run = () => requestRecovery(root, 'alpha', 'sol');
  assert.equal((await run()).restored, false);
  assert.equal(f.calls.length, 0);
  time = 2000;
  assert.equal((await run()).restored, false);
  assert.equal(health.allowed('alpha', 'sol'), false);
  answer = null;
  assert.match((await run()).message, /过载/);
  assert.equal(health.snapshot().find(row => row.model === 'sol').until, 347000);
  time = 347000;
  answer = '5';
  assert.equal((await run()).restored, true);
  assert.equal(health.allowed('alpha', 'sol'), true);
  assert.equal(health.allowed('alpha', 'other'), false);
  assert.equal((await run()).restored, false);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every(call => call.id === 'alpha' && JSON.parse(call.body).model === 'sol'));
});

test('complete function history survives restart, manual removal, quota rotation and missing old links', async t => {
  const root = mkdtempSync(join(tmpdir(),'uma-tool-history-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let exhausted = false;
  let sequence = 0;
  const call = id => ({id,type:'function',function:{name:'read',arguments:'{}'}});
  const pair = id => [{role:'assistant',tool_calls:[call(id)]},{role:'tool',tool_call_id:id,content:'saved '+id}];
  const options = {...pooled,root,persistBindings:true,quotaHint:row=>exhausted && row.id===betaId ? 0 : 90,
    reply(res) {
      const message = {role:'assistant',tool_calls:[call('call-'+(++sequence))]};
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[{message,finish_reason:'tool_calls'}]}));
    }};
  let f = await fixture(t,options);
  const send = async (messages,expected) => {
    const body = JSON.stringify({model:'fixture',messages});
    const before = f.calls.length;
    const response = await f.send({key:'pool',path:'/v1/chat/completions',body});
    const result = await response.json();
    assert.equal(response.status,200,JSON.stringify(result));
    assert.equal(f.calls.length,before+1);
    assert.equal(f.calls.at(-1).id,expected);
    assert.equal(f.calls.at(-1).body,body);
    return result.choices[0].message.tool_calls[0].id;
  };
  const history = [{role:'user',content:'continue'}];
  const first = await send(history,'alpha');
  await f.close();
  f = await fixture(t,options);
  f.rows[0].enabled = false;
  history.push(...pair(first));
  const second = await send(history,betaId);
  f.rows[0].enabled = true;
  exhausted = true;
  history.push(...pair(second));
  await send(history,'alpha');
  for (let i=0;i<140;i++) history.push(...pair('untracked-'+i));
  await send(history,'alpha');
  // UMA can replace an older result with a compacted result several turns later.
  const [early,lateResult] = pair('compacted');
  early.reasoning_content = 'inline reasoning';
  const compacted = [early,...pair('interleaved'),{role:'user',content:'continue'},
    {...lateResult,content:[{type:'text',text:'shortened result'}]}];
  for (let count=3;count<=500;count++) {
    compacted.push(...pair('history-'+count));
    if ([128,129,500].includes(count)) await send(compacted,'alpha');
  }
  await send(pair('unknown'),'alpha');
  const parallel = {role:'assistant',tool_calls:[call('one'),call('two')]};
  await send([parallel,pair('two')[1],pair('one')[1]],'alpha');
  const beforePinned = f.calls.length;
  const pinned = await f.send({key:'pool',path:'/v1/chat/completions',
    headers:{'x-codex-turn-state':'private'},body:JSON.stringify({messages:pair('unknown')})});
  assert.equal(pinned.status,409);
  assert.equal(f.calls.length,beforePinned);
  for (const messages of [
    [...pair('duplicate'),...pair('duplicate')],
    [{...early,reasoning_details:[{type:'encrypted',data:'opaque'}]},lateResult],
    [{...early,reasoning_content:{id:'remote'}},lateResult],
    [parallel,pair('one')[1]],
    [pair('unknown')[1]], [pair('unknown')[0]], [...pair('unknown'),pair('unknown')[1]],
    [...pair('unknown'),{role:'user',content:[{type:'file',file:{file_id:'private'}}]}]
  ]) {
    const before = f.calls.length;
    const response = await f.send({key:'pool',path:'/v1/chat/completions',body:JSON.stringify({messages})});
    assert.equal(response.status,409);
    assert.equal(f.calls.length,before);
  }
});
