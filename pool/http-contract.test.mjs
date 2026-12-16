// Offline contract for the pinned macOS executable and its Codex API-key adapter.
// This is NOT an OAuth, official client identity, public network or TLS test.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { clientKey, gateway } from './gateway.mjs';
import { createHealth } from './health.mjs';
import { createPolicy } from './policy.mjs';

const loop = '127.0.0.1';
const release = new URL('../.build/CLIProxyAPI_8.1.16_darwin_aarch64.tar.gz', import.meta.url);
const sha256 = '2e53cc6104a5d1c19c1bcd18819261732d3c8594161d29a9260a5d13cffc4fa6';
const syntheticKey = () => randomBytes(32).toString('hex');
const frame = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const close = s => new Promise(resolve => { s.close(resolve); s.closeAllConnections(); });
async function listen(server, port = 0) {
  server.listen(port, loop);
  await once(server, 'listening');
  return server.address().port;
}
async function bodyOf(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function startExecutor(dir, receiver, backendKey, providerKey) {
  const archive = readFileSync(release);
  assert.equal(createHash('sha256').update(archive).digest('hex'), sha256, 'release digest');
  const binary = join(dir, 'cli-proxy-api');
  const env = { HOME: dir, PATH: '/usr/bin:/bin', TMPDIR: dir };
  writeFileSync(binary, execFileSync('/usr/bin/tar', ['-xzOf', '-', 'cli-proxy-api'], {
    cwd: dir, env, input: archive, maxBuffer: 250 * 1024 * 1024,
  }), { mode: 0o700 });
  const reserve = createServer();
  const port = await listen(reserve);
  await close(reserve);
  mkdirSync(join(dir, 'auth'), { mode: 0o700 });
  const config = {
    'config-version': 8, server: { host: loop, port, discovery: { enabled: false }, 'kv-store': { disabled: true } },
    management: { 'allow-remote': false, 'disable-control-panel': true },
    access: { 'api-keys': [backendKey] }, oauth: { 'auth-dir': join(dir, 'auth') },
    requests: { 'passthrough-headers': true }, routing: { retry: { 'request-retry': 0, 'max-retry-credentials': 1 } },
    upstream: { codex: { 'disable-codex-cloaking': true, 'stream-bootstrap-buffering': false } },
    'api-keys': { codex: [{ name: 'fixture', 'base-url': `http://${loop}:${receiver}`,
      models: [{ name: 'fixture-model' }], keys: [{ 'api-key': providerKey, 'disable-codex-cloaking': true, websockets: false }] }] },
    plugins: { enabled: false }, observability: { logs: { 'request-log': false, 'logging-to-file': false, 'error-logs-max-files': 0 } },
  };
  writeFileSync(join(dir, 'config.yaml'), JSON.stringify(config), { mode: 0o600 });
  // Do not fall back to an unconstrained process if Seatbelt is unavailable.
  const profile = `(version 1)(allow default)(deny network*)
    (allow network-bind network-inbound (local ip "localhost:${port}"))
    (allow network-outbound (remote ip "localhost:${receiver}"))
    (deny file-read-data file-write* (subpath "/Users"))`;
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, binary, '--config', join(dir, 'config.yaml'), '--local-model'],
    { env, cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  let sandboxFailure = '';
  child.stderr.on('data', chunk => {
    if (/sandbox_apply: Operation not permitted/.test(chunk)) sandboxFailure = 'sandbox_apply: Operation not permitted';
    else if (/sandbox-exec:/.test(chunk) && !sandboxFailure) sandboxFailure = 'sandbox-exec rejected the profile';
  });
  const ended = new Promise(resolve => { child.once('close', resolve); child.once('error', resolve); });
  const stop = async () => { child.kill('SIGKILL'); await ended; };
  try {
    for (let i = 0; i < 100; i++) {
      if (!child.pid || child.exitCode !== null || child.signalCode) throw new Error(sandboxFailure ? `系统拒绝启用测试网络沙箱；未降级执行 (${sandboxFailure})` : '固定版执行器未能在隔离配置下启动');
      // A free port alone does not establish ownership. Do not send even the
      // synthetic inference request to an unrelated listener winning the race.
      try {
        const listeners = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(child.pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { env, encoding: 'utf8', stdio: ['ignore','pipe','ignore'] });
        if (listeners.split('\n').filter(s => s.startsWith('n')).join() === `n${loop}:${port}`) return { port, stop };
      } catch { /* not listening yet */ }
      await delay(50);
    }
    throw new Error('隔离执行器未监听指定回环端口');
  } catch (error) { await stop(); throw error; }
}

test('固定版 HTTP 两跳：JSON、连续 SSE、拒绝与已输出后断流', { timeout: 45000 }, async () => {
  const dir = mkdtempSync('/private/tmp/uma-http-contract-');
  const backendKey = syntheticKey(), providerKey = syntheticKey(), entryKey = clientKey('fixture', backendKey), sentinel = syntheticKey();
  const servers = [], first = [], second = [];
  let executor, brokenStream;
  const capture = (req, body, key, forbidden) => {
    const wire = JSON.stringify([req.url, req.headers, body]);
    return { method: req.method, path: req.url, body, authorized: req.headers.authorization === `Bearer ${key}`,
      clean: forbidden.every(v => !wire.includes(v)) && !['cookie','x-api-key','proxy-authorization','chatgpt-account-id'].some(n => n in req.headers),
      turn: req.headers['x-codex-turn-state'], agent: req.headers['user-agent'] };
  };
  try {
    const upstream = createServer(async (req, res) => {
      const body = await bodyOf(req);
      second.push(capture(req, body, providerKey, [entryKey, backendKey, sentinel]));
      const step = JSON.parse(body).input[0].content[0].text;
      if (step === 'reject') { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"fixture rejection"}}'); return; }
      const response = { id: `resp_${step}`, object: 'response', model: 'fixture-model', status: 'completed', output: [] };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-codex-turn-state': `state-${step}`, 'set-cookie': `fixture=${sentinel}` });
      res.write(frame('response.created', { response: { ...response, status: 'in_progress' } }));
      res.write(frame('response.output_text.delta', { delta: `delta-${step}` }));
      if (step === 'break') { brokenStream = res; return; } // destroyed only after client observes the delta
      res.end(frame('response.completed', { response }));
    });
    servers.push(upstream);
    executor = await startExecutor(dir, await listen(upstream), backendKey, providerKey);
    const tap = createServer(async (req, res) => {
      const body = await bodyOf(req);
      first.push(capture(req, body, backendKey, [entryKey, providerKey, sentinel]));
      const forward = request({ hostname: loop, port: executor.port, path: req.url, method: req.method, headers: req.headers }, incoming => {
        res.writeHead(incoming.statusCode, incoming.headers);
        incoming.on('error', () => res.destroy()); incoming.pipe(res);
      });
      forward.on('error', () => res.destroy()); res.once('close', () => forward.destroy()); forward.end(body);
    });
    servers.push(tap);
    let tapPort;
    for (let candidate = 19380; candidate < 19400; candidate++) {
      try { tapPort = await listen(tap, candidate); break; } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }
    }
    assert.ok(tapPort, 'no available fixture listener');
    const authDir = join(dir, 'accounts', 'fixture', 'auth');
    mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const claims = {
      sub: 'contract-fixture',
      'https://api.openai.com/auth': { chatgpt_user_id: 'fixture-user', chatgpt_account_id: 'fixture-workspace', chatgpt_plan_type: 'team' },
    };
    const access_token = 'a.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.c';
    writeFileSync(join(authDir, 'fixture.json'), JSON.stringify({
      type: 'codex', access_token, refresh_token: 'fixture-refresh', account_id: 'fixture-workspace',
    }), { mode: 0o600 });
    const proxy = gateway({ root: dir, accounts: () => [{ id: 'fixture', enabled: true, port: tapPort }], backendKey: () => backendKey,
      health: createHealth(), policy: createPolicy({ config: {} }), qualityConfig: null, recoveryConfig: { enabled: false } });
    servers.push(proxy);
    const port = await listen(proxy);
    let turn;
    for (const step of ['json', 'one', 'two', 'reject', 'break']) {
      const body = JSON.stringify({ model: 'fixture-model', stream: !['json','reject'].includes(step),
        input: [{ role: 'user', content: [{ type: 'input_text', text: step }] }] });
      const prior = step === 'two' ? turn : undefined;
      const res = await fetch(`http://${loop}:${port}/v1/responses`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), body,
        headers: { 'content-type': 'application/json', 'user-agent': 'contract-fixture/1', authorization: `Bearer ${entryKey}`,
          cookie: `fixture=${sentinel}`, 'x-api-key': sentinel, 'chatgpt-account-id': sentinel, 'session-id': 'fixture-session', ...(prior && { 'x-codex-turn-state': prior }) } });
      assert.equal(res.status, step === 'reject' ? 400 : 200, step);
      assert.equal(res.headers.has('set-cookie'), false);
      let text = '', interrupted = false;
      try { for await (const chunk of res.body) {
        text += Buffer.from(chunk).toString();
        if (step === 'break' && text.includes('delta-break')) brokenStream.destroy();
      } } catch (err) { if (step !== 'break' || err.name === 'TimeoutError' || !brokenStream?.destroyed) throw err; interrupted = true; }
      assert.ok([entryKey, backendKey, providerKey, sentinel].every(v => !JSON.stringify([...res.headers]).includes(v) && !text.includes(v)), 'client credential boundary');
      if (step === 'reject') assert.match(text, /fixture rejection/);
      else if (step === 'json') assert.equal(JSON.parse(text).id, 'resp_json');
      else {
        assert.match(res.headers.get('content-type'), /text\/event-stream/);
        const events = text.split(/\r?\n/).filter(s => s.startsWith('data: {')).map(s => JSON.parse(s.slice(6)));
        assert.ok(events.some(e => e.type === 'response.output_text.delta' && e.delta === `delta-${step}`));
        if (step === 'break') {
          assert.ok(interrupted || events.some(e => ['error','response.failed'].includes(e.type) || e.error));
          assert.ok(!events.some(e => e.type === 'response.completed'));
        } else assert.ok(events.some(e => e.type === 'response.completed' && e.response.id === `resp_${step}`));
      }
      if (step === 'one') { turn = res.headers.get('x-codex-turn-state'); assert.equal(turn, 'state-one'); }
      assert.equal(first.length, ['json','one','two','reject','break'].indexOf(step) + 1);
      assert.equal(second.length, first.length, 'one provider call per gateway request');
      const a = first.at(-1), b = second.at(-1);
      assert.ok(a.authorized && a.clean && b.authorized && b.clean, 'hop credential boundary');
      assert.equal(a.path, '/v1/responses'); assert.equal(b.path, '/responses');
      assert.equal(a.method, 'POST'); assert.equal(b.method, 'POST');
      assert.equal(a.body, body); assert.equal(JSON.parse(b.body).input[0].content[0].text, step);
      assert.equal(a.agent, 'contract-fixture/1'); assert.equal(b.agent, a.agent);
      assert.equal(a.turn, prior); assert.equal(b.turn, prior);
    }
  } finally {
    brokenStream?.destroy(); await executor?.stop(); await Promise.all(servers.map(close));
    assert.match(dir, /^\/private\/tmp\/uma-http-contract-[a-zA-Z0-9]{6}$/); assert.equal(realpathSync(dir), dir);
    rmSync(dir, { recursive: true });
  }
});
