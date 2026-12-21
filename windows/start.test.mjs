import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runtimeFile } from '../checks/release.mjs';
const base = mkdtempSync(join(tmpdir(), 'win-pair-'));
const previous = process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA = base;
after(() => {
  if (previous === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = previous;
  rmSync(base,{recursive:true,force:true});
});
const { readSlots } = await import('../pool/accounts.mjs');
const { defaultRoot } = await import('../pool/account-catalog.mjs');
import { readPoolStatus } from '../runtime/pool-status.mjs';
import { openWindowsDefault } from '../admin/default-private.mjs';
const { startPair, configure } = await import('./start.mjs');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'win-中文 '));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  return root;
}

test('Windows inventory includes native modules and scripts, not tests or local builds', () => {
  for (const file of ['windows/start.mjs','windows/acl.ps1','windows/build.ps1','windows/start.cmd']) assert.equal(runtimeFile(file),true);
  for (const file of ['windows/start.test.mjs','.build/cli-proxy-api.exe']) assert.equal(runtimeFile(file),false);
});

test('private slot setup rejects reserved or duplicate ports and never replaces a config', t => {
  const root = fixture(t);
  for (const ports of [[],['80','80'],['0'],['65536'],['18316'],['18400'],['1e3']]) assert.throws(() => configure(root,ports));
  configure(root,['7897','7898']);
  assert.deepEqual(readSlots(root).slots.map(s => s.environment.proxyPort),[7897,7898]);
  assert.throws(() => configure(root,['7899']), {code:'EEXIST'});
  assert.equal(readSlots(root).slots.length,2);
});

test('same-process resident and console require authentication; collision rolls back only new gateway', async t => {
  const root = process.platform === 'win32' ? defaultRoot : fixture(t);
  const pair = await startPair(root,0,0);
  t.after(() => pair.close());
  assert.equal((await fetch(pair.url+'api/state')).status,401);
  assert.equal((await fetch(`http://127.0.0.1:${pair.port}/v1/models`)).status,401);
  assert.deepEqual((await readPoolStatus(root)).running,[]);
  const other = process.platform === 'win32' ? root : fixture(t);
  await assert.rejects(startPair(other,Number(new URL(pair.url).port),0),{code:'EADDRINUSE'});
  if (other !== root) assert.equal(await readPoolStatus(other),null);
  assert.deepEqual((await readPoolStatus(root)).running,[]);
  assert.equal((await fetch(pair.url)).status,200);
  assert.ok(readFileSync(join(root,'admin-password.txt')).length);
  await pair.close();
  assert.equal(await readPoolStatus(root),null);
});

test('default browser refuses non OAuth targets without opening an app',async () => {
  for (const target of ['file:///x','https://auth.openai.com.invalid/oauth/authorize','https://auth.openai.com/other']) assert.equal(await openWindowsDefault(target),false);
});

test('autostart is optional, non-elevated and preserves data on uninstall', () => {
  const source=readFileSync(new URL('./task.ps1',import.meta.url),'utf8');
  assert.match(source,/-RunLevel Limited/);
  assert.match(source,/-AtLogOn -User/);
  assert.doesNotMatch(source,/Remove-Item|Stop-Process|RunLevel Highest/);
});

test('recovery must use the checked connection and release its reservation on refusal', async () => {
  const {createQualityProbe}=await import('../pool/quality.mjs');
  const calls=[];
  const probe=createQualityProbe({accounts:()=>[{id:'alpha',port:18400,enabled:true}],backendKey:()=> 'synthetic',
    reserveProbe:()=>()=>calls.push('released'),connectExecutor:(row,done)=>{calls.push(row.port);done(Error('refused'));}});
  assert.equal((await probe({id:'alpha',model:'model-a',input:'5'})).success,false);
  assert.deepEqual(calls,[18400,'released']);
});
