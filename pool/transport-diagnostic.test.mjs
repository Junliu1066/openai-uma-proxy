import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { diagnose } from './transport-diagnostic.mjs';

const host = '127.0.0.1';
let identity, wrongName;
function certificate(name) {
  // The ephemeral key exists only in memory and openssl's stdin, never in argv or a file.
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = privateKey.export({ format: 'pem', type: 'pkcs8' });
  const cert = execFileSync('/usr/bin/openssl', ['req', '-new', '-x509', '-days', '1',
    '-key', '/dev/stdin', '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`],
  { input: key, stdio: ['pipe', 'pipe', 'pipe'] });
  return { key, cert };
}
before(() => { identity = certificate('localhost'); wrongName = certificate('wrong.invalid'); });

async function listen(server) {
  server.listen(0, host); await once(server, 'listening');
  return server.address().port;
}
async function setup(t, { credentials = identity, deny = false, handle = (_req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: synthetic\n\n');
} } = {}) {
  const seen = { connects: 0, originTcp: 0, business: 0 };
  const sockets = new Set();
  function track(socket) { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); }
  const origin = https.createServer(credentials, (req, res) => { seen.business++; handle(req, res); });
  origin.on('connection', s => { seen.originTcp++; track(s); });
  const originPort = await listen(origin);
  const proxy = http.createServer();
  proxy.on('connection', track);
  proxy.on('connect', (req, client, head) => {
    seen.connects++;
    if (deny || req.url !== `${host}:${originPort}` || head.length) {
      return client.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
    }
    const peer = net.connect(originPort, host, () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      client.pipe(peer).pipe(client);
    });
    track(peer);
    peer.on('error', () => client.destroy()); client.on('error', () => peer.destroy());
    client.once('close', () => peer.destroy()); peer.once('close', () => client.destroy());
  });
  const proxyPort = await listen(proxy);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    for (const server of [proxy, origin]) if (server.listening) await new Promise(done => server.close(done));
  });
  return { run: opts => diagnose({ proxyPort, originPort, ca: identity.cert, ...opts }), seen, proxy };
}

test('固定回环 GET：响应首字节、分片事件边界与流结束分别计时', async t => {
  let received;
  const { run, seen } = await setup(t, { handle(req, res) {
    received = [req.method, req.url, req.headers.authorization, req.headers.cookie];
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(': ignored\r\n\r\ndata: synthetic\r');
    setTimeout(() => res.end('\n\r\n'), 60);
  } });
  const r = await run();
  assert.equal(r.ok, true); assert.equal(r.httpStatus, 200); assert.equal(r.connectStatus, 200);
  assert.deepEqual(received, ['GET', '/diagnostic/events', undefined, undefined]);
  assert.deepEqual(seen, { connects: 1, originTcp: 1, business: 1 });
  const seq = ['proxyTcp', 'connectReply', 'tls', 'firstByte', 'headers', 'firstBodyByte', 'firstSse', 'total'];
  for (const [i, name] of seq.entries()) {
    assert.ok(Number.isFinite(r.ms[name])); if (i) assert.ok(r.ms[name] >= r.ms[seq[i - 1]], name);
  }
  assert.ok(r.ms.firstSse - r.ms.firstBodyByte >= 25);
  assert.ok(!JSON.stringify(r).includes('synthetic'));
});

test('拒绝 CONNECT 或代理不可达：不直连源站', async t => {
  const { run, seen, proxy } = await setup(t, { deny: true });
  const denied = await run();
  assert.equal(denied.stage, 'connect'); assert.equal(denied.connectStatus, 407);
  await new Promise(done => proxy.close(done));
  const down = await run();
  assert.equal(down.stage, 'proxy-tcp'); assert.equal(down.ok, false);
  assert.deepEqual(seen, { connects: 1, originTcp: 0, business: 0 });
});

for (const trustWrong of [false, true]) test(trustWrong ? '受信证书主机名不匹配时不发送 HTTP' : '不受信证书不发送 HTTP', async t => {
  const { run, seen } = await setup(t, { credentials: wrongName });
  const r = await run({ ca: trustWrong ? wrongName.cert : identity.cert });
  assert.equal(r.stage, 'tls'); assert.equal(r.reason, 'tls-failed'); assert.equal(r.ms.tls, undefined);
  assert.deepEqual(seen, { connects: 1, originTcp: 1, business: 0 });
});

for (const [name, body, end, stage, reason] of [
  ['仅心跳和未完成的事件', ': heartbeat\n\ndata: partial\n', true, 'first-sse', 'no-complete-event'],
  ['收到 HTTP 头但等不到完整事件', 'data: partial\n', false, 'first-sse', 'deadline'],
  ['已收到完整事件但流未结束', 'data: one\n\n', false, 'stream-end', 'deadline'],
]) test(`${name}：失败有界且只请求一次`, async t => {
  const { run, seen } = await setup(t, { handle(_req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(body); if (end) res.end();
  } });
  const r = await run({ deadlineMs: 500 });
  assert.equal(r.stage, stage); assert.equal(r.reason, reason); assert.equal(r.ok, false);
  assert.equal(Object.hasOwn(r.ms, 'firstSse'), stage === 'stream-end');
  assert.deepEqual(seen, { connects: 1, originTcp: 1, business: 1 });
});

test('带 BOM 的空 data 字段与裸 CR 空行也会派发事件', async t => {
  const { run } = await setup(t, { handle(_req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('\ufeffdata\r\r');
  } });
  assert.equal((await run()).ok, true);
});

for (const [name, reply, reason] of [
  ['HTTP 重定向', res => res.writeHead(302, { Location: '/never-follow' }).end(), 'unexpected-response'],
  ['正文超限', res => res.end('x'.repeat(65537)), 'body-limit'],
  ['完整事件后异常断流', res => res.write('data: one\n\n', () => setTimeout(() => res.destroy(), 30)), 'incomplete-stream'],
]) test(`${name}只发一次，不把错误响应当作成功`, async t => {
  const { run, seen } = await setup(t, { handle(_req, res) {
    res.setHeader('Content-Type', 'text/event-stream'); reply(res);
  } });
  const r = await run();
  assert.equal(r.ok, false); assert.equal(r.reason, reason);
  if (reason === 'incomplete-stream') assert.ok(r.ms.firstSse > 0);
  assert.deepEqual(seen, { connects: 1, originTcp: 1, business: 1 });
});

test('拒绝 URL、非法端口和无界时限', () => {
  for (const opts of [{ proxyPort: 'http://public.invalid' }, { originPort: 65536 }, { deadlineMs: 0 }, { deadlineMs: 30001 }]) {
    assert.throws(() => diagnose({ proxyPort: 1, originPort: 2, ca: identity.cert, ...opts }), /回环/);
  }
});
