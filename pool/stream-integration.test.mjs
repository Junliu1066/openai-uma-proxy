import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { changeTags } from '../admin/tags.mjs';
import { gateway } from './gateway.mjs';
import { createHealth } from './health.mjs';
import { transportHints } from './stream-continuity.mjs';

const identity = id => (id === 'alpha' ? '1' : '2').repeat(64);
const sse = { 'content-type': 'text/event-stream' };
const completed = 'data: ' + JSON.stringify({ type: 'response.completed', response: {
  id: 'resp_fixture', status: 'completed', usage: { input_tokens: 5, output_tokens: 3 },
  output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }],
} }) + '\n\n';
const complete = res => res.writeHead(200, sse).end(completed);

async function fixture(t, reply, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'uma-stream-'));
  const servers = [], rows = [], calls = [], records = [], attempts = [];
  const recorded = Promise.withResolvers();
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
    rmSync(root, { recursive: true, force: true });
  });
  for (const id of ['alpha', 'beta']) {
    const server = createServer(async (req, res) => {
      for await (const _ of req) { /* consume synthetic POST */ }
      calls.push(id);
      reply(res, calls.length);
    });
    for (let port = 19330; port < 19360; port++) {
      server.listen(port, '127.0.0.1');
      try { await once(server, 'listening'); break; }
      catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
    }
    assert.ok(server.listening);
    servers.push(server);
    rows.push({ id, enabled: true, port: server.address().port });
  }
  const health = createHealth({ root, now: options.now, identity, credential: () => null });
  const proxy = gateway({ root, accounts: () => rows, backendKey: () => 'a'.repeat(64), identity, health,
    poolAuthorize: key => key === 'pool', authorizeKey: key => ['fixed', 'bench'].includes(key) ? 'alpha' : null,
    allowFailover: () => true, recoveryConfig: null, qualityConfig: null, observeUsage: true,
    onRequest(record) { records.push(record); recorded.resolve(record); },
    onResult(result) { attempts.push(result); }, ...options });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  servers.push(proxy);
  const send = (key = 'pool', extra = {}) => fetch(`http://127.0.0.1:${proxy.address().port}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fixture', input: 'text', prompt_cache_key: 'session', stream: true, ...extra }),
    signal: AbortSignal.timeout(4000),
  });
  return { send, calls, records, attempts, health, root, proxy, recorded: recorded.promise };
}

test('SSE 仅在完整事件之间保活，不拆分 UTF-8、CRLF 或改变统计', async t => {
  const start = Buffer.from('data: {"type":"response.output_text.delta","delta":"中文"}\r\n\r\n');
  const split = start.indexOf('中') + 1;
  let peer;
  const f = await fixture(t, res => {
    peer = res;
    res.writeHead(200, sse).write(start.subarray(0, split));
  }, { heartbeatMs: 12 });
  const response = await f.send();
  const reader = response.body.getReader();
  const chunks = [(await reader.read()).value];
  await delay(45);
  peer.write(start.subarray(split, -1));
  await delay(45);
  peer.write(start.subarray(-1));
  while (!Buffer.concat(chunks).includes(': keep-alive\n\n')) chunks.push((await reader.read()).value);
  peer.end(completed);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const body = Buffer.concat(chunks).toString();
  assert.ok(body.startsWith(start.toString()));
  assert.equal(body.replaceAll(': keep-alive\n\n', ''), start.toString() + completed);
  assert.deepEqual(f.records.map(r => [r.success, r.inputTokens, r.outputTokens]), [[true, 5, 3]]);
});

for (const enabled of [true, false]) test(`上游断流不重放，只有可迁移后续请求避让，切换=${enabled}`, async t => {
  let peer;
  const f = await fixture(t, (res, n) => {
    if (n !== 1) return complete(res);
    peer = res;
    res.writeHead(200, sse).write('data: {"type":"response.output_text.delta","delta":"part"}\n\n');
  }, { allowFailover: () => enabled });
  const reader = (await f.send()).body.getReader();
  assert.equal((await reader.read()).done, false);
  peer.destroy();
  await assert.rejects(reader.read());
  assert.equal((await f.recorded).retried, false);
  assert.deepEqual(f.calls, ['alpha']);
  assert.equal(await (await f.send('pool', { background: true })).text(), completed);
  assert.equal(await (await f.send()).text(), completed);
  assert.deepEqual(f.calls, ['alpha', 'alpha', enabled ? 'beta' : 'alpha']);
});

test('避让提示随端口、身份、模型及到期时间隔离', () => {
  let time = 1;
  const hints = transportHints(() => time), row = { id: 'alpha', port: 19330 };
  hints.mark(row, identity('alpha'), 'fixture');
  assert.equal(hints.affected(row, 'fixture', identity), true);
  assert.equal(hints.affected({ ...row, port: 19331 }, 'fixture', identity), false);
  assert.equal(hints.affected(row, 'fixture', () => identity('beta')), false);
  assert.equal(hints.affected(row, 'other', identity), false);
  time += 30_000;
  assert.equal(hints.affected(row, 'fixture', identity), false);
});

for (const streaming of [true, false]) test(`普通生成静默超时关闭两端，不被下游保活续命，SSE=${streaming}`, { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers();
  const f = await fixture(t, (res, n) => {
    if (n > 1) return complete(res);
    res.once('close', closed.resolve);
    res.writeHead(200, streaming ? sse : { 'content-type': 'application/json' });
    res.flushHeaders();
  }, { heartbeatMs: 10, upstreamIdleTimeoutMs: 160 });
  const response = await f.send();
  const reader = response.body.getReader();
  let bytes = '';
  await assert.rejects(async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      bytes += Buffer.from(value).toString();
    }
  }, error => error.name !== 'TimeoutError');
  if (streaming) assert.match(bytes, /: keep-alive\n\n/);
  else assert.equal(bytes, '');
  await Promise.all([closed.promise, f.recorded]);
  assert.deepEqual(f.records.map(r => [r.errorType, r.retried]), [['upstream_idle_timeout', false]]);
  assert.deepEqual(f.calls, ['alpha']);
  assert.equal(await (await f.send()).text(), completed);
  assert.deepEqual(f.calls, ['alpha', 'beta']);
});

for (const [headers, wait] of [
  [{ 'retry-after': '12', 'retry-after-ms': '45001' }, '46'],
  [{ 'retry-after-ms': '45001' }, '46'],
  [{}, '60'],
]) test(`固定账号 429 正文中断，首次与后续等待一致：${JSON.stringify(headers)}`, async t => {
  const f = await fixture(t, res => {
    res.writeHead(429, headers).write('{');
    setTimeout(() => res.destroy(), 40);
  }, { now: () => 1000 });
  for (let i = 0; i < 2; i++) {
    const response = await f.send('fixed');
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), wait);
    await response.text();
  }
  assert.deepEqual(f.calls, ['alpha']);
});

test('429 残缺时合并最长等待，后续共享门禁各记一次历史，不重复落账', async t => {
  const f = await fixture(t, res => {
    res.writeHead(429, { 'retry-after': '2', 'retry-after-ms': '70999' }).write('{');
    setTimeout(() => res.destroy(), 40);
  }, { now: () => 1000 });
  for (const [index, key] of ['pool', 'pool', 'fixed'].entries()) {
    const response = await f.send(key);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '71');
    if (index === 0) assert.equal(response.headers.get('x-should-retry'), 'false');
    assert.doesNotMatch(await response.text(), /owner|[a-f0-9]{64}/);
  }
  assert.deepEqual(f.records.map(r => r.errorType), ['upstream_error', 'upstream_domain_limit', 'upstream_domain_limit']);
  assert.deepEqual(f.calls, ['alpha']);
  assert.deepEqual(f.attempts.map(r => r.retryAfter), ['71']);
  const ledger = JSON.parse(readFileSync(join(f.root, 'routing-health', 'faults.json'), 'utf8'));
  assert.deepEqual(ledger.rows.map(r => [r.count, r.until, r.pendingPid]), [[1, 71999, undefined]]);
});

test('等待重试时共享门禁变化不追加物理尝试或重复历史', async t => {
  const f = await fixture(t, res => {
    res.writeHead(429, { 'retry-after-ms': '100' }).end('{"error":{"code":"rate_limit_exceeded"}}');
  }, { now: () => 1000, rateRetryMarginMs: 10 });
  const response = await f.send();
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, 'upstream_domain_limit');
  assert.deepEqual(f.calls, ['alpha']);
  assert.deepEqual(f.attempts.map(r => r.status), [429]);
  assert.deepEqual(f.records.map(r => [r.errorType, r.retried]), [['upstream_domain_limit', false]]);
});

test('固定账号额度拒绝记一次历史，凭据已变的纯授权复测也受额度门禁', async t => {
  const f = await fixture(t, complete, { quotaHint: () => 0 });
  const response = await f.send('fixed');
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.code, 'quota_exhausted');
  assert.deepEqual(f.records.map(r => [r.account, r.errorType]), [['alpha', 'quota_exhausted']]);
  assert.deepEqual(f.attempts, []);
  assert.deepEqual(f.proxy.recoveryLimits({ storageOK: true, faults: [{ id: 'alpha', reason: 'auth', credentialChanged: true }] }),
    [{ id: 'alpha', message: '当前账号额度暂停', until: null }]);
  assert.deepEqual(f.calls, []);
});

test('固定入口仅题库授权消耗标签次数，普通固定访问仍可用', async t => {
  const f = await fixture(t, complete, { isBenchmark: (key, id) => key === 'bench' && id === 'alpha' });
  const rule = { color: 'blue', enabled: true, priority: 'high', limit: 1 };
  const tag = changeTags(f.root, { action: 'tag-create', name: '限量', rule }, Error).tags[0].id;
  changeTags(f.root, { action: 'tag-move', tag, ids: ['alpha'] }, Error);
  assert.equal(await (await f.send('bench')).text(), completed);
  const denied = await f.send('bench');
  assert.equal(denied.status, 503);
  assert.equal((await denied.json()).error.code, 'tag_unavailable');
  assert.equal(await (await f.send('fixed')).text(), completed);
  assert.deepEqual(f.calls, ['alpha', 'alpha']);
});
