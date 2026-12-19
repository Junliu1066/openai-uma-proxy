import { token } from '../pool/workspace-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,writeFileSync,readFileSync,rmSync,statSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {workspaceChoice} from './workspaces.mjs';
import {existingWorkspace,importSub2Account,readAccounts} from '../pool/accounts.mjs';
import {createAdminService} from './service.mjs';

const env={proxyPort:17999,locale:'en_US.UTF-8',timezone:'UTC'};
const record={account_id:'personal',access_token:token('personal','free')};
const personal={account_id:'personal',plan_type:'free',structure:'personal'};
const team={account_id:'team1',plan_type:'team',structure:'workspace'};
const query=(items,usage=team)=>async (path,options)=>{
  assert.equal(options.proxy,'http://127.0.0.1:17999');
  if(path.includes('/accounts/check/'))return {accounts:items.map(account=>({account}))};
  assert.equal(options.accountId,usage.expected??usage.account_id);
  return usage;
};
test('deduplicate official IDs, prefer one team, require choice across teams',async()=>{
  const list=await workspaceChoice(record,env,undefined,query([personal,team,personal,{...team,is_deactivated:true,account_id:'gone'}]));
  assert.equal(list.preferred,'team1');assert.equal(list.choices.length,2);
  assert.ok(!JSON.stringify(list).includes('secret'));
  assert.equal((await workspaceChoice(record,env,undefined,query([team,{...team,account_id:'team2'}]))).preferred,'');
  await assert.rejects(workspaceChoice(record,env,'fake',query([team])),/选择/);
  await assert.rejects(workspaceChoice(record,env,'team1',query([team],{...personal,expected:'team1'})),/不匹配/);
});
test('preview writes no account, confirmed team persists, failed switch preserves credentials, cross-workspace switch requires a new login',async t=>{
  const root=mkdtempSync(join(tmpdir(),'workspace-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'egress.json'),JSON.stringify({allowSharedIp:false,slots:[{node:'test',...env}]}));
  const account={platform:'openai',type:'oauth',credentials:{access_token:token('team1'),refresh_token:'refresh',chatgpt_account_id:'team1',expires_at:1900000000}};
  const choose=(id,usage)=> (r,e)=>workspaceChoice(r,e,id,query([personal,team],usage));
  assert.equal((await importSub2Account(root,account,choose())).preferred,'team1');
  assert.deepEqual(readAccounts(root),[]);
  assert.equal((await importSub2Account(root,account,choose('team1'))).status,'imported');
  const file=join(root,'accounts/account-1/auth/codex.json'),before=readFileSync(file,'utf8');
  assert.equal(JSON.parse(before).plan_type,'team');
  const fileId = statSync(file).ino;
  const preview = await existingWorkspace(root, 'account-1', choose(), true);
  assert.equal(preview.status, 'preview');
  assert.equal(preview.current, 'team1');
  assert.equal(statSync(file).ino, fileId);
  assert.equal(readFileSync(file, 'utf8'), before);
  // Even an identical byte-for-byte replacement invalidates a pending read.
  await assert.rejects(existingWorkspace(root, 'account-1', async () => {
    writeFileSync(file + '.replacement', before, { mode: 0o600 });
    renameSync(file + '.replacement', file);
    return preview;
  }, true), /账号授权或出口已变化/);
  await assert.rejects(existingWorkspace(root, 'account-1', async () => {
    writeFileSync(file + '.rotated', before, { mode: 0o600 });
    renameSync(file + '.rotated', file);
    throw Object.assign(new Error('stale workspace selection'), { target: personal });
  }, false), /账号授权或出口已变化/);
  assert.equal((await existingWorkspace(root, 'account-1', choose('team1'), false)).status, 'switched');
  assert.equal((await importSub2Account(root,account,choose('team1'))).status,'skipped');
  await assert.rejects(existingWorkspace(root,'account-1',choose('personal',{...team,expected:'personal'}),false));
  assert.equal(readFileSync(file,'utf8'),before);
  await assert.rejects(existingWorkspace(root,'account-1',choose('personal',personal),false),/重新授权/);
  assert.equal(readFileSync(file,'utf8'),before);
  assert.equal(readAccounts(root)[0].enabled,false);
});

test('a personal token cannot be imported as Team, even if the workspace list contains it', async t => {
  const root=mkdtempSync(join(tmpdir(),'workspace-import-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'egress.json'),JSON.stringify({allowSharedIp:false,slots:[{node:'test',...env}]}));
  const account={platform:'openai',type:'oauth',credentials:{access_token:record.access_token,refresh_token:'refresh',chatgpt_account_id:'personal',expires_at:1900000000}};
  await assert.rejects(importSub2Account(root,account,(r,e)=>workspaceChoice(r,e,'team1',query([personal,team]))),/重新授权/);
  assert.deepEqual(readAccounts(root),[]);
});

test('existing account preview releases the catalog lock and rejects changed credentials', async t => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-preview-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'egress.json'), JSON.stringify({ allowSharedIp: false, slots: [{ node: 'test', ...env }] }));
  const account = { platform: 'openai', type: 'oauth', credentials: {
    access_token: token('team1'), refresh_token: 'refresh', chatgpt_account_id: 'team1', expires_at: 1900000000,
  } };
  assert.equal((await importSub2Account(root, account, (r, e) => workspaceChoice(r, e, 'team1', query([team])))).status, 'imported');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const manager = createAdminService({
    root, accounts: () => [...readAccounts(root), { id: 'beta', enabled: true, port: 18999 }],
    async verifyWorkspace() {
      entered.resolve();
      await release.promise;
      return { choices: [] };
    },
    async changeAccounts(action, ids) {
      assert.equal(existsSync(join(root, '.accounts.lock')), false);
      assert.equal(action, 'disable');
      assert.deepEqual(ids, ['beta']);
      return true;
    },
  });
  const preview = manager.action({ action: 'workspace-list', id: 'account-1' });
  try {
    await Promise.race([entered.promise, preview]);
    assert.throws(() => manager.action({ action: 'disable', ids: ['account-1'] }), { code: 'testing' });
    assert.deepEqual(await manager.action({ action: 'disable', ids: ['beta'] }), { ids: ['beta'] });
    const credential = join(root, 'accounts/account-1/auth/codex.json');
    const data = JSON.parse(readFileSync(credential, 'utf8'));
    writeFileSync(credential, JSON.stringify({ ...data, refresh_token: 'rotated-synthetic' }));
    release.resolve();
    await assert.rejects(preview, /账号授权或出口已变化/);
  } finally {
    release.resolve();
    await manager.close();
  }
});
