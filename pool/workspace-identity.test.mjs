import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { token } from './workspace-fixture.mjs';
import { commitLogin, matches, workspaceIssue } from './workspace-identity.mjs';

const record = (id, plan = 'team', user) => ({
  type: 'codex', account_id: id, plan_type: plan, access_token: token(id, plan, user), refresh_token: 'fixture',
});
test('identity checks the exact workspace, plan and optional ID token', () => {
  assert.ok(matches(record('a')));
  assert.ok(matches(record('a'), 'a', 'business'));
  assert.ok(!matches(record('a'), 'b', 'team'));
  assert.ok(!matches(record('a'), 'a', 'free'));
  assert.ok(!matches({ ...record('a'), id_token: token('b') }));
  assert.ok(!matches({ ...record('a'), access_token: 'invalid' }));
});
test('legacy mismatch and refresh block require verified same-owner OAuth before atomic replacement', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['auth','stage']) mkdirSync(join(dir,name), {mode:0o700});
  const path = join(dir,'auth','old.json'), stage = join(dir,'stage');
  const write = value => writeFileSync(join(stage,'new.json'),JSON.stringify(value),{mode:0o600});
  const original = JSON.stringify({...record('a'),access_token:token('personal','free')});
  writeFileSync(path,original,{mode:0o600});
  assert.match(workspaceIssue(dir),/重新授权/);
  writeFileSync(join(dir,'workspace-blocked'),'');
  const verify = async () => ({account_id:'a',plan_type:'team'});
  for (const bad of [record('b'),record('personal','free'),record('a','team','other')]) {
    write(bad);
    await assert.rejects(commitLogin(dir,stage,undefined,undefined,verify));
    assert.equal(readFileSync(path,'utf8'),original);
  }
  write(record('a'));
  await assert.rejects(commitLogin(dir,stage,'a','team',async()=>({account_id:'b',plan_type:'team'})));
  assert.equal(readFileSync(path,'utf8'),original);
  await commitLogin(dir,stage,'a','team',verify);
  assert.equal(workspaceIssue(dir),null);
  assert.ok(matches(JSON.parse(readFileSync(path))));
});

test('the actual login CLI commits the staged record, checks it, and rejects a different target', t => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const auth = join(dir, 'auth'), stage = join(dir, 'stage');
  for (const folder of [auth, stage]) mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(stage, 'new.json'), JSON.stringify(record('first')), { mode: 0o600 });
  const cli = fileURLToPath(new URL('./workspace-identity.mjs', import.meta.url));
  const run = (command, ...args) => spawnSync(process.execPath, [cli, command, dir, ...args], {
    encoding: 'utf8', timeout: 5000, env: { UMA_LOGIN_TARGET: '', UMA_LOGIN_PLAN: '' },
  });
  const commit = () => run('commit', stage, 'http://127.0.0.1:1');
  const initial = commit();
  assert.equal(initial.status, 0, initial.stderr);
  const check = run('check');
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout.trim(), 'first team');
  const path = join(auth, 'codex.json'), saved = readFileSync(path, 'utf8');
  writeFileSync(join(stage, 'new.json'), JSON.stringify(record('different')));
  const rejected = commit();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /UMA_WORKSPACE_MISMATCH/);
  assert.equal(readFileSync(path, 'utf8'), saved);
});

test('the commit process reaches the bound verifier for an existing record and preserves it on refusal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-cli-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const folder of ['auth', 'stage']) mkdirSync(join(dir, folder), { mode: 0o700 });
  const path = join(dir, 'auth', 'old.json'), stage = join(dir, 'stage');
  const original = JSON.stringify(record('same'));
  writeFileSync(path, original, { mode: 0o600 });
  writeFileSync(join(stage, 'new.json'), JSON.stringify({ ...record('same'), refresh_token: 'fixture-renewed' }), { mode: 0o600 });
  // This loopback proxy rejects CONNECT; no credential or request reaches an outside host.
  let connections = 0;
  const proxy = createServer();
  proxy.on('connect', (_req, socket) => { connections++; socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); });
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const cli = fileURLToPath(new URL('./workspace-identity.mjs', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [cli, 'commit', dir, stage, `http://127.0.0.1:${proxy.address().port}`], {
    encoding: 'utf8', timeout: 5000, env: { UMA_LOGIN_TARGET: 'same', UMA_LOGIN_PLAN: 'team' },
  }), error => error.code === 1 && /UMA_WORKSPACE_MISMATCH/.test(error.stderr));
  assert.equal(connections, 1);
  assert.equal(readFileSync(path, 'utf8'), original);
});

test('first manual login saves the authorized workspace without another lookup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manual-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['auth', 'stage']) mkdirSync(join(dir, name), { mode: 0o700 });
  const stage = join(dir, 'stage');
  writeFileSync(join(stage, 'new.json'), JSON.stringify(record('first')), { mode: 0o600 });
  await commitLogin(dir, stage, undefined, undefined, () => assert.fail('unexpected workspace lookup'));
  const saved = JSON.parse(readFileSync(join(dir, 'auth', 'codex.json')));
  assert.equal(saved.account_id, 'first');
  assert.ok(matches(saved));
});
