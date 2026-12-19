import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installFixtureIdentity } from './workspace-fixture.mjs';
import { routingIdentity } from './accounts.mjs';
import { gateway } from './gateway.mjs';
import { createHealth } from './health.mjs';
import { modelId, observeBody } from './observe.mjs';

const frame = obj => `data: ${JSON.stringify(obj)}\n\n`;
const responsesUsage = { input_tokens: 7, output_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 3 } };
const chatUsage = { prompt_tokens: 7, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 3 } };
const doneEvent = { type: 'response.completed', response: { usage: responsesUsage } };
const privateMarker = 'private-message-marker';
const requestBody = JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: privateMarker }] });

async function fixture(t, handlers, onRecord) {
  const rows = [], calls = [], attempts = [], records = [];
  let port = 18830;
  for (const [index, handler] of handlers.entries()) {
    const account = ['alpha', 'beta'][index];
    const server = createServer(async (req, res) => {
      let bytes = ''; for await (const chunk of req) bytes += chunk;
      calls.push({ account, bytes }); handler(res);
    });
    for (;;) {
      server.listen(port++, '127.0.0.1');
      try { await once(server, 'listening'); break; }
      catch (e) { if (e.code !== 'EADDRINUSE' || port > 18890) throw e; }
    }
    t.after(() => { server.close(); server.closeAllConnections(); });
    rows.push({ id: account, enabled: true, port: server.address().port });
  }
  let resolveRecord;
  const recorded = new Promise(resolve => { resolveRecord = resolve; });
  const root = mkdtempSync(join(tmpdir(),'uma-telemetry-fixture-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for (const {id} of rows) installFixtureIdentity(root,id);
  const proxy = gateway({ root, health: createHealth(), accounts: () => rows, backendKey: () => 'backend-private', poolAuthorize: key => key === 'user-private',
    allowFailover: () => true, observeUsage: true, onResult: row => attempts.push(row),
    onRequest(row) { records.push(row); resolveRecord(row); return onRecord?.(); },
  });
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
  t.after(() => { proxy.close(); proxy.closeAllConnections(); });
  const call = (route, extra = {}) => fetch(`http://127.0.0.1:${proxy.address().port}/v1/${route}`, {
    method: 'POST', headers: { authorization: 'Bearer user-private', 'content-type': 'application/json' }, body: requestBody,
    signal: AbortSignal.timeout(3000), ...extra,
  });
  return { root, records, recorded, attempts, calls, call };
}

for (const [protocol, route] of [['responses', 'responses'], ['chat_completions', 'chat/completions']]) {
  for (const streaming of [true, false]) test(`${protocol} ${streaming ? 'SSE' : 'JSON'} forwards private bytes but emits only typed metrics`, async t => {
    const chat = protocol === 'chat_completions';
    const payload = streaming ? (chat ? frame({ choices: [{ delta: { role: 'assistant' } }] }) + frame({ choices: [{ delta: { content: privateMarker } }] }) + frame({ choices: [], usage: chatUsage }) + 'data: [DONE]\n\n' : frame({ type: 'response.output_text.delta', delta: privateMarker }) + frame(doneEvent)) : JSON.stringify(chat ? { model: 'resolved', choices: [{ message: { content: privateMarker } }], usage: chatUsage } : { model: 'resolved', status: 'completed', output: [{ text: privateMarker }], usage: responsesUsage });
    const f = await fixture(t, [res => { res.setHeader('content-type', streaming ? 'text/event-stream' : 'application/json'); res.end(payload); }]);
    const res = await f.call(route); assert.equal(await res.text(), payload);
    const row = await f.recorded;
    assert.equal(f.records.length, 1);
    assert.deepEqual(f.calls, [{ account: 'alpha', bytes: requestBody }]);
    assert.ok(Number.isSafeInteger(row.at) && Math.abs(row.at - Date.now()) < 5000);
    assert.ok(row.durationMs >= 0);
    if (streaming) assert.ok(Number.isInteger(row.ttftMs) && row.ttftMs >= 0 && Number.isInteger(row.outputMs) && row.outputMs >= 0);
    assert.deepEqual(row, { owner:routingIdentity(f.root,'alpha'), task:null, routeReason:'new', at: row.at, platform: 'OpenAI', protocol, account: 'alpha', model: streaming ? 'fixture-model' : 'resolved', success: true, errorType: null, retried: false, inputTokens: 7, outputTokens: 5, cachedTokens: 0, reasoningTokens: 3, ttftMs: streaming ? row.ttftMs : null, outputMs: streaming ? row.outputMs : null, durationMs: row.durationMs });
  });
}

test('SSE timing starts on non-empty output only, not role, ping or an empty tool delta', () => {
  for (const chat of [true, false]) {
    let time = 10;
    const ob = observeBody(chat ? 'chat_completions' : 'responses', 'text/event-stream', undefined, () => time);
    const send = obj => ob.push(Buffer.from(frame(obj)));
    ob.push(Buffer.from(': ping\n\n'));
    send(chat ? { choices: [{ delta: { role: 'assistant', tool_calls: [{}] } }] } : { type: 'response.created' });
    send(chat ? { choices: [{ delta: { content: '' } }] } : { type: 'response.output_text.delta', delta: '' });
    assert.equal(ob.state.first, null);
    time = 3200;
    send(chat ? { choices: [{ delta: { tool_calls: [{ function: { arguments: '{' } }] } }] } : { type: 'response.function_call_arguments.delta', delta: '{' });
    time = 13200;
    if (chat) {
      send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      time += 9000; send({ choices: [], usage: chatUsage }); ob.push(Buffer.from('data: [DONE]\n\n'));
    } else send(doneEvent);
    ob.end(); assert.equal(ob.state.first, 3200); assert.equal(ob.state.terminal - ob.state.first, 10000);
  }
});

test('provider rate limits are reported once without switching accounts', async t => {
  const f = await fixture(t, [res => res.writeHead(429, { 'retry-after': '40' }).end(), res => res.end()]);
  const response = await f.call('responses');
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '40');
  await response.text();
  assert.equal((await f.recorded).retried, false);
  assert.deepEqual(f.calls.map(call => call.account), ['alpha']);
});

test('explicit overload failover counts attempts twice but emits only one request for the final account', async t => {
  // A verified cooldown, unlike a bare overload, excludes the first account immediately.
  const f = await fixture(t, [res => res.writeHead(502, { 'retry-after': '30' }).end(JSON.stringify({ error: { code: 'server_is_overloaded' } })), res => { res.setHeader('content-type', 'text/event-stream'); res.end(frame(doneEvent)); }]);
  assert.equal(await (await f.call('responses')).text(), frame(doneEvent));
  assert.deepEqual(f.attempts.map(r => [r.id, r.status]), [['alpha', 502], ['beta', 200]]);
  assert.equal(f.records.length, 1); assert.equal(f.records[0].retried, true); assert.equal(f.records[0].account, 'beta');
  assert.equal(f.records[0].ttftMs, null); assert.equal(f.records[0].outputMs, null); assert.equal(f.records[0].model, 'fixture-model');
});

test('unsupported model preserves the upstream reason and records the affected model once', async t => {
  const body = JSON.stringify({ error: { code: 'model_not_found', message: 'fixture-model is unavailable' } });
  const f = await fixture(t, [res => res.writeHead(400, { 'content-type': 'application/json' }).end(body)]);
  assert.equal(await (await f.call('responses')).text(), body);
  const row = await f.recorded;
  assert.equal(row.errorType, 'model_not_found');
  assert.equal(row.model, 'fixture-model');
  assert.equal(row.retried, false);
});

test('HTTP failure with rejected telemetry neither exposes diagnostics nor changes the response', async t => {
  const f = await fixture(t, [res => { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: privateMarker })); }], () => Promise.reject(new Error(privateMarker)));
  const res = await f.call('responses'); assert.equal(res.status, 503); assert.deepEqual(await res.json(), { error: privateMarker });
  const row = await f.recorded; assert.equal(row.success, false); assert.equal(row.errorType, 'http_503'); assert.equal(row.inputTokens, null);
  assert.equal(JSON.stringify(row).includes(privateMarker), false);
});

test('a downstream cancellation and an upstream interruption remain distinct, one record each', async t => {
  for (const client of [true, false]) {
    let stream;
    const f = await fixture(t, [res => { stream = res; res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(frame({ type: 'response.output_text.delta', delta: 'x' })); }]);
    const abort = new AbortController();
    const res = await f.call('responses', { signal: AbortSignal.any([AbortSignal.timeout(3000), abort.signal]) });
    const reader = res.body.getReader(); await reader.read();
    if (client) abort.abort(); else stream.destroy();
    await assert.rejects(reader.read());
    const row = await f.recorded; assert.equal(row.errorType, client ? 'client_aborted' : 'upstream_error'); assert.equal(row.success, false);
    assert.equal(row.outputTokens, null); assert.equal(row.outputMs, null); assert.equal(f.records.length, 1);
  }
});

test('protocol errors cannot become successful due to HTTP 200 or a trailing [DONE]', () => {
  for (const [protocol, payload, error] of [
    ['responses', frame({ type: 'response.failed', response: { error: { message: privateMarker } } }), 'upstream_error'],
    ['responses', frame({ type: 'response.incomplete' }), 'incomplete'],
    ['chat_completions', frame({ error: { message: privateMarker } }) + 'data: [DONE]\n\n', 'upstream_error'],
    ['chat_completions', frame({ choices: [{ delta: { content: privateMarker } }] }), 'incomplete'],
  ]) {
    const ob = observeBody(protocol, 'text/event-stream'); ob.push(Buffer.from(payload)); ob.end();
    assert.equal(ob.state.error, error); assert.equal(JSON.stringify(ob.state).includes(privateMarker), false);
  }
});

test('opaque/oversized or missing usage is not treated as zero; model metadata rejects credential formats', () => {
  for (const secret of ['sk-secret', 'uma-pool.' + 'a'.repeat(64), 'pool.alias.' + 'f'.repeat(64), 'a'.repeat(64), 'Bearer secret']) assert.equal(modelId(secret), null);
  for (const [encoding, bytes] of [['gzip', Buffer.from('not json')], [undefined, Buffer.alloc(1024 * 1024 + 1)], [undefined, Buffer.from('{"status":"completed","usage":{"output_tokens":-1}}')]]) {
    const ob = observeBody('responses', 'application/json', encoding); ob.push(bytes); ob.end(); assert.deepEqual(ob.state.usage, {}); assert.equal(ob.state.first, null);
  }
});

for (const [reason, expected, n = 1] of [
  ['stop', null], ['tool_calls', null], [null, 'client_aborted'],
  ['length', 'incomplete'], ['content_filter', 'incomplete'], ['stop', 'client_aborted', 2],
  ['error', 'upstream_error'], ['unknown', 'client_aborted'],
]) test(`client closes before HTTP end: ${reason}, n=${n}`, { timeout: 5000 }, async t => {
  const f = await fixture(t, [res => {
    res.setHeader('content-type', 'text/event-stream');
    res.write(frame({ choices: [{ delta: { content: 'output' } }] }));
    if (reason === 'error') res.write(frame({ error: { message: 'failed' } }));
    res.write(frame({ choices: [{ index: 0, finish_reason: reason === 'error' ? 'stop' : reason }], usage: chatUsage }));
    // Keep HTTP open after the last frame so the client wins the close race.
  }]);
  const res = await f.call('chat/completions', { body: JSON.stringify({ ...JSON.parse(requestBody), n }) });
  const reader = res.body.getReader();
  let bytes = '';
  while (!bytes.includes('completion_tokens')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    bytes += Buffer.from(chunk.value);
  }
  await reader.cancel();
  const row = await f.recorded;
  assert.equal(row.errorType, expected);
  assert.equal(row.success, expected === null);
  assert.equal(row.outputTokens, 5);
  assert.equal(row.outputMs !== null, expected === null);
  assert.equal(f.records.length, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(Boolean(f.attempts[0].interrupted), expected !== null);
});

test('Responses completion before HTTP close preserves success', { timeout: 5000 }, async t => {
  const f = await fixture(t, [res => {
    res.setHeader('content-type', 'text/event-stream');
    res.write(frame(doneEvent));
  }]);
  const res = await f.call('responses');
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal((await f.recorded).success, true);
  assert.equal(f.attempts[0].completed, true);
});

test('unobserved HTTP successes remain unknown and forward the original response', async t => {
  const { gzipSync } = await import('node:zlib');
  for (const [type, payload, encoding] of [
    ['application/octet-stream', Buffer.from('opaque')],
    ['application/json', Buffer.from(JSON.stringify({ status: 'completed', padding: 'x'.repeat(1024 * 1024) }))],
    ['application/json', Buffer.from('{"status":"completed"}'), 'gzip'],
    ['text/event-stream', Buffer.from('data: [DONE]\n\n'), 'chat'],
    ['application/json', Buffer.from('{"choices":[{}]}'), 'chat'],
  ]) {
    const f = await fixture(t, [res => {
      res.setHeader('content-type', type);
      if (encoding === 'gzip') res.setHeader('content-encoding', 'gzip');
      res.end(encoding === 'gzip' ? gzipSync(payload) : payload);
    }]);
    const response = await f.call(encoding === 'chat' ? 'chat/completions' : 'responses');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-encoding'), encoding === 'gzip' ? 'gzip' : null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
    const row = await f.recorded;
    assert.equal(row.success, null);
    assert.equal(row.errorType, 'completion_unknown');
    assert.equal(row.outputTokens, null);
  }
});
