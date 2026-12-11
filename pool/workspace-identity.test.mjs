import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

test('a damaged block marker leaves the original credentials intact', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blocked-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['auth', 'stage', 'workspace-blocked']) mkdirSync(join(dir, name), { mode: 0o700 });
  const original = JSON.stringify(record('a'));
  const path = join(dir, 'auth', 'old.json');
  writeFileSync(path, original, { mode: 0o600 });
  writeFileSync(join(dir, 'stage', 'new.json'), JSON.stringify({ ...record('a'), refresh_token: 'new-fixture' }), { mode: 0o600 });
  await assert.rejects(commitLogin(dir, join(dir, 'stage'), 'a', 'team', async () => ({ account_id: 'a', plan_type: 'team' })));
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.match(workspaceIssue(dir), /重新授权/);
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
