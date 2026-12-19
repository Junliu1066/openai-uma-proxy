import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boundProfile, openAccountBrowser, showLoginBrowser } from './account-browser.mjs';

test('profile persists per account and rejects changed IP, changed settings and unavailable checks', async t => {
  const root = await mkdtemp(join(tmpdir(),'bound-login-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for (const id of ['alpha','beta']) await mkdir(join(root,'accounts',id),{recursive:true,mode:0o700});
  const environment = {proxyPort:17901,locale:'en_US.UTF-8',timezone:'UTC'};
  const row = {id:'alpha',environment};
  const check = async () => [{ip:'192.0.2.1'}];
  const path = await boundProfile(root,row,check);
  assert.equal(await boundProfile(root,row,check),path);
  assert.notEqual(await boundProfile(root,{...row,id:'beta'},check),path);
  assert.ok(!(await readFile(join(path,'uma-binding'),'utf8')).includes('192.0.2.1'));
  await assert.rejects(boundProfile(root,row,async()=>[{ip:'192.0.2.2'}]),{code:'BINDING_CHANGED'});
  await assert.rejects(boundProfile(root,{...row,environment:{...environment,proxyPort:17902}},check),{code:'BINDING_CHANGED'});
  let launches=0;
  const session=openAccountBrowser(root,row,'https://auth.openai.com/',new AbortController().signal,{
    check:async()=>{throw Error('offline')},run:()=>{launches++}
  });
  assert.equal((await session.ready).opened,false);
  await session.closed;
  assert.equal(launches,0);
  assert.deepEqual(await readdir(path),['uma-binding']);
});

test('duplicate opens share a launch and a changed binding cannot reopen',async()=>{
  const login={id:'alpha',phase:'running',url:'https://auth.openai.com/',proxyPort:17901};
  let count=0,port=17901;
  const open=()=>showLoginBrowser(login,'/',()=>[{id:'alpha',environment:{proxyPort:port}}],()=>{
    count++;
    return {ready:Promise.resolve({opened:true}),closed:Promise.resolve()};
  });
  await Promise.all([open(),open()]);
  assert.equal(count,1);
  port++;
  assert.equal((await open()).opened,false);
  assert.equal(count,1);
});

test('late results stay with their own login and a failed launch can be retried', async () => {
  const row = {id:'alpha',environment:{proxyPort:17901}};
  const old = {id:row.id,proxyPort:17901,url:'old',phase:'running'};
  const current = {...old,url:'new'};
  const first = Promise.withResolvers();
  const pending = showLoginBrowser(old,'/',()=>[row],()=>({ready:first.promise}));
  await Promise.resolve();
  old.phase = 'failed';
  old.url = null;
  old.message = 'expired';
  const retry = result => showLoginBrowser(current,'/',()=>[row],()=>({ready:Promise.resolve(result)}));
  assert.equal((await retry({opened:false,message:'offline'})).opened,false);
  first.resolve({opened:true});
  await pending;
  assert.equal(old.message,'expired');
  assert.equal(current.message,'offline');
  assert.equal((await retry({opened:true})).opened,true);
});
