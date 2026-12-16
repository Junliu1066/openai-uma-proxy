import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import { launchCodex, findClient, LaunchError } from './codex-launch.mjs';
import { createAdminService } from './service.mjs';
import { launchKeys } from './codex-launch-keys.mjs';
import { validId } from '../pool/accounts.mjs';

function temporary(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'uma-codex-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const basic = { id: 'fixture', target: 'cli', key: 'synthetic-bearer', model: 'fixture', catalog: [{ slug: 'fixture' }], port: 18499 };

test('CLI 经常驻网关对双账号分别签发与预检；实例停止不切换账号', async t => {
  const root = temporary(t), rows = [], calls = [], launches = [];
  for (let port = 19320; rows.length < 2 && port < 19499; port++) {
    const s = createServer(); s.listen(port, '127.0.0.1');
    try { await once(s, 'listening'); } catch (e) { if (e.code === 'EADDRINUSE') continue; throw e; }
    await new Promise(done => s.close(done));
    rows.push({ id: rows.length ? 'beta' : 'alpha', port, enabled: true, environment: { proxyPort: 9999 } });
  }
  const options = { root, accounts: () => rows, checkAuthorized: () => true, backendKey: () => 'f'.repeat(64) };
  const owner = createAdminService({ ...options, gatewayPort: 0, startChild(id) {
    const child = new EventEmitter();
    const server = createServer((req, res) => {
      if (!req.headers.authorization) return res.writeHead(401).end();
      calls.push(id); req.resume();
      res.setHeader('content-type','application/json'); res.end(JSON.stringify(req.url === '/v1/models?client_version=0.153.4' ? {models:[{slug:id}]} : {data:[{id}]}));
    });
    server.listen(rows.find(r => r.id === id).port, '127.0.0.1');
    child.kill = () => server.close(() => child.emit('exit', 0)); return child;
  } });
  t.after(() => owner.close());
  await owner.action({action:'start', ids:rows.map(r=>r.id)});
  await owner.action({action:'gateway-start', ids:[]});
  const port = (await owner.state()).gateway.port;
  const admin = createAdminService({ ...options, gatewayPort: port, openCodex: async a => launches.push(a) });
  t.after(() => admin.close());
  for (const [i, { id }] of rows.entries()) {
    assert.deepEqual(await admin.action({ action:'codex-cli', ids:[id] }), {id,target:'cli',requested:true});
    assert.equal(launches[i].model, id);
  }
  assert.deepEqual(calls, ['alpha','alpha','beta','beta']);
  assert.deepEqual(launches[0].catalog, [{slug:'alpha'}]);
  assert.deepEqual(launches[1].catalog, [{slug:'beta'}]);
  for (const suffix of ['?client_version=0.153.4','/catalog/codex']) {
    for (const a of launches) {
      const url = `http://127.0.0.1:${port}/v1/models${suffix}`;
      assert.equal((await fetch(url)).status, 401);
      const response = await fetch(url, {headers:{authorization:'Bearer '+a.key}});
      assert.deepEqual(await response.json(), {models:[{slug:a.id}]});
    }
  }
  const list = a => fetch(`http://127.0.0.1:${port}/v1/models`, {headers:{authorization:'Bearer '+a.key}});
  const results = await Promise.all(launches.map(async a => (await (await list(a)).json()).data[0].id));
  assert.deepEqual(results,['alpha','beta']);
  await owner.action({action:'stop',ids:['alpha']});
  const before = calls.length;
  assert.equal((await list(launches[0])).status,503); assert.equal(calls.length,before);
});

test('独立签名支持多会话、拒绝篡改、过期、其他路由及删除后同名重加', async t => {
  const root = temporary(t), keys = launchKeys(root, validId), now = Date.now();
  const path = '/v1/responses', a = keys.issue('alpha', now), b = keys.issue('beta', now);
  keys.issue('alpha', now);
  assert.equal(keys.authorize(a, path, now), 'alpha');
  assert.equal(keys.authorize(a.replace('alpha', 'beta'), path, now), undefined);
  assert.equal(keys.authorize(a, '/v1/chat/completions', now), undefined);
  assert.equal(keys.authorize(a, path, now + 3600000), undefined);
  const catalog = join(root, 'accounts.json');
  const rows = JSON.stringify([{ id: 'alpha', port: 18420, enabled: false }]);
  writeFileSync(catalog, rows, { mode: 0o600 });
  await promisify(execFile)(process.execPath, [new URL('../pool/accounts.mjs', import.meta.url).pathname, '--root', root, 'remove', 'alpha'].map(decodeURI));
  writeFileSync(catalog, rows);
  const replacement = keys.issue('alpha', now);
  assert.equal(keys.authorize(a, path, now), undefined);
  assert.equal(keys.authorize(replacement, path, now), 'alpha');
  assert.equal(keys.authorize(b, path, now), 'beta');
});

test('桌面使用分离实例；CLI 打开终端；私有路径不复用，命令不含凭证', async t => {
  const root = temporary(t), calls = [];
  for (const target of ['desktop', 'desktop', 'cli']) await launchCodex({ root, ...basic, target }, {
    find: async () => '/fixture', open: async (...args) => calls.push(args),
  });
  for (const [cmd, args] of calls.slice(0, 2)) {
    assert.equal(cmd, '/usr/bin/open'); assert.equal(args[0], '-n');
    const userData = args[4].split('=')[1];
    assert.equal(args.at(-1), '--user-data-dir=' + userData);
    assert.equal(statSync(userData).mode & 0o777, 0o700);
    const home = args[2].split('=')[1];
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'auth.json'))), { auth_mode: 'apikey', OPENAI_API_KEY: basic.key });
    assert.equal(statSync(join(home, 'auth.json')).mode & 0o777, 0o600);
  }
  assert.notEqual(calls[0][1][2], calls[1][1][2]); assert.notEqual(calls[0][1][4], calls[1][1][4]);
  assert.deepEqual(calls[2][1].slice(0, 2), ['-b', 'com.apple.Terminal']);
  const script = readFileSync(calls[2][1][2], 'utf8');
  assert.match(script, /env -i HOME=/); assert.equal(script.includes(basic.key), false);
  assert.equal(JSON.stringify(calls).includes(basic.key), false);
});

test('拒绝不安全私有路径与未知客户端，不打开窗口', async t => {
  const root = temporary(t); symlinkSync(tmpdir(), join(root, 'codex-sessions'));
  for (const [find, code] of [[() => 'fixture', 'launch_failed'], [() => { throw new LaunchError('isolation_unverified'); }, 'isolation_unverified']]) {
    await assert.rejects(launchCodex({ root, ...basic }, { find, open: () => assert.fail('不应启动') }), { code });
  }
});

test('严格单账号动作；未授权、无出口、伪网关均不启动，不向未知监听器发 bearer', async t => {
  const root = temporary(t), sent = [];
  const s = createServer((req, res) => { sent.push(req.headers.authorization); res.writeHead(401).end(); });
  s.listen(0, '127.0.0.1'); await once(s, 'listening'); t.after(() => s.close());
  const rows = [{ id: 'alpha', enabled: false, port: 18420 }];
  const svc = createAdminService({ root, accounts: () => rows, gatewayPort: s.address().port, checkAuthorized: () => true, openCodex: () => assert.fail('不应启动') });
  t.after(() => svc.close());
  const action = (ids, more) => svc.action({ action: 'codex-cli', ids, ...more });
  for (const ids of [[], ['alpha', 'beta']]) await assert.rejects(action(ids), { code: 'invalid_action' });
  await assert.rejects(action(['alpha'], { binary: '/elsewhere' }), { code: 'invalid_action' });
  await assert.rejects(action(['alpha']), { code: 'account_not_ready' });
  rows[0].enabled = true;
  await assert.rejects(action(['alpha']), { code: 'egress_not_bound' });
  rows[0].environment = { proxyPort: 12345 };
  await assert.rejects(action(['alpha']), { code: 'route_not_ready' });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^Bearer launchcheck\./);
  assert.equal(launchKeys(root, validId).authorize(sent[0].slice(7), '/v1/responses', Date.now()), undefined);
});

test('本机真实 Codex CLI 在私有配置下向合成 /responses 发送网关凭证', async t => {
  let client;
  try { client = await findClient('cli'); } catch { return t.skip('本机没有可验证的 Codex CLI'); }
  const root = temporary(t), seen = [];
  const s = createServer((req, res) => {
    seen.push([req.url, req.headers.authorization]); req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"type":"response.completed","response":{"id":"resp_fixture","status":"completed","output":[]}}\n\n');
  });
  s.listen(0, '127.0.0.1'); await once(s, 'listening'); t.after(() => s.close());
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, CODEX_HOME: root };
  const exec = promisify(execFile);
  const bundled = await exec(client, ['debug', 'models', '--bundled'], { cwd: root, env, maxBuffer: 8 * 1024 * 1024 });
  const catalog = [{ ...JSON.parse(bundled.stdout).models[0], slug: basic.model }];
  await launchCodex({ root, ...basic, catalog, port: s.address().port }, { find: () => client, open: async () => {} });
  const dir = join(root, 'codex-sessions', readdirSync(join(root, 'codex-sessions'))[0]);
  const deny = 'http://127.0.0.1:1';
  const decoded = await exec(client, ['debug', 'models'], { cwd: dir, timeout: 15000,
    env: { ...env, HOME: dir, CODEX_HOME: join(dir, 'codex'), HTTPS_PROXY: deny, NO_PROXY: '127.0.0.1' } });
  assert.deepEqual(JSON.parse(decoded.stdout).models.map(row => row.slug), [basic.model]);
  const child = spawn(client, ['exec', '--strict-config', '--skip-git-repo-check', '--ephemeral', 'OK'], {
    cwd: join(dir, 'workspace'), stdio: ['ignore', 'ignore', 'pipe'], timeout: 18000,
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, CODEX_HOME: join(dir, 'codex'),
      ALL_PROXY: deny, HTTP_PROXY: deny, HTTPS_PROXY: deny, NO_PROXY: '127.0.0.1' },
  });
  let errors = ''; child.stderr.on('data', data => { errors += data; });
  const [status] = await once(child, 'close');
  assert.equal(status, 0, errors.replaceAll(basic.key, '[redacted]'));
  assert.deepEqual(seen.filter(([url]) => url === '/v1/responses'), [['/v1/responses', 'Bearer ' + basic.key]]);
});
