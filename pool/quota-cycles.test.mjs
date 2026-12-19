import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHistory } from './history.mjs';
import { quotaRows } from './quota-cycles.mjs';
import { normalizeUsage } from '../admin/usage.mjs';
import { createAdminServer } from '../admin/server.mjs';

const owner = 'a'.repeat(64), other = 'b'.repeat(64), account = 'local', seconds = 60;
const rootFor = t => { const root = mkdtempSync(join(tmpdir(),'quota-cycles-')); t.after(() => rmSync(root,{recursive:true})); return root; };
const sample = (pct,reset,plan='team') => ({ planType:plan, primary:{usedPercent:pct, windowSeconds:seconds, resetAt:new Date(reset).toISOString()} });
const record = (h,at,tokens,extra={}) => h.record({account,owner,success:true,inputTokens:tokens,outputTokens:0,durationMs:5,at,...extra});

test('真实 worker 保留各周期首末值；相邻同套餐周期仅比较观测区间的本机用量', async t => {
  const root = rootFor(t), h = createHistory(root);
  for (const [offset,tokens] of [[0,200],[60000,100]]) {
    h.recordQuota(account,owner,sample(5,offset+60000),offset+10,offset+20);
    record(h,offset+300,tokens);
    record(h,offset+400,9999,{account:'elsewhere'});
    record(h,offset+500,9999,{owner:other});
    h.recordQuota(account,owner,sample(7,offset+60000),offset+1000,offset+1100);
    h.recordQuota(account,owner,sample(7,offset+60000),offset+1000,offset+1100);
  }
  await h.close();
  const reopened = createHistory(root); t.after(() => reopened.close());
  const {cycles} = await reopened.quotaCycles(account,owner);
  assert.equal(cycles.length,2);
  assert.deepEqual(cycles[0],{kind:'primary', windowSeconds:60,resetAt:new Date(120000).toISOString(),firstUsedPercent:5,lastUsedPercent:7,observedTokens:100,tokensPerPoint:50,changePercent:-50,samples:2});
  assert.equal(cycles[1].tokensPerPoint,100);
  assert.deepEqual(await reopened.quotaCycles(account,other),{cycles:[]});
});

test('队列丢弃请求后重开数据库也不会把少算的 token 当作可比额度', async t => {
  const root = rootFor(t), h = createHistory(root);
  h.recordQuota(account,owner,sample(10,60000),10,20);
  h.recordQuota(account,owner,sample(12,60000),1000,1010);
  record(h,300,100);
  for (const scope of [{account,owner:other},{account:'unaffected',owner}]) {
    h.recordQuota(scope.account,scope.owner,sample(10,120000),60010,60020);
    h.recordQuota(scope.account,scope.owner,sample(12,120000),61000,61010);
    record(h,60300,100,scope);
  }
  // Both neighbours have complete usage. A missing change must be due to the gap,
  // not merely to having no adjacent cycle with which to compare.
  for (const base of [60000,120000]) {
    h.recordQuota(account,owner,sample(10,base+60000),base+10,base+20);
    record(h,base+300,100);
    h.recordQuota(account,owner,sample(12,base+60000),base+1000,base+1010);
  }
  for (let i=0;i<512;i++) record(h,62000,1);
  assert.equal(record(h,60400,100),false);
  await h.close();
  const reader=createHistory(root); t.after(()=>reader.close());
  const {cycles:[after,cycle,before]}=await reader.quotaCycles(account,owner);
  assert.equal(before.tokensPerPoint,50);
  assert.equal(cycle.lastUsedPercent,12);
  assert.equal(cycle.observedTokens,null);
  assert.equal(cycle.tokensPerPoint,null);
  assert.equal(cycle.changePercent,null);
  assert.equal(after.tokensPerPoint,50);
  assert.equal(after.changePercent,null);
  for (const [id, identity] of [[account,other],['unaffected',owner]]) {
    const {cycles:[unaffected]}=await reader.quotaCycles(id,identity);
    assert.equal(unaffected.tokensPerPoint,50);
  }
});

test('不把钳制、缺身份、过期或缺周期的窗口当原始证据', () => {
  const normalized = n => normalizeUsage({plan_type:'team',rate_limit:{primary_window:{used_percent:n,limit_window_seconds:60,reset_at:60}}});
  assert.equal(quotaRows(account,owner,normalized(1.234),1,2)[0].percent,1.234);
  for (const n of [101,-1,null]) assert.deepEqual(quotaRows(account,owner,normalized(n),1,2),[]);
  assert.deepEqual(quotaRows(account,null,normalized(1),1,2),[]);
  assert.deepEqual(quotaRows(account,owner,normalized(1),59999,60000),[]);
});

test('缺失 token、旧身份不明、采样边界重叠及百分比倒退均不估算', async t => {
  const h=createHistory(rootFor(t)); t.after(()=>h.close());
  for (const [i,extra] of [{inputTokens:null},{owner:null},{durationMs:900},{success:false},{retried:true},{}].entries()) {
    const base=i*60000;
    h.recordQuota(account,owner,sample(2,base+60000),base+10,base+20);
    record(h,base+300,100,extra);
    if (i===5) h.recordQuota(account,owner,sample(1,base+60000),base+350,base+360);
    h.recordQuota(account,owner,sample(4,base+60000),base+500,base+520);
  }
  const {cycles}=await h.quotaCycles(account,owner);
  assert.equal(cycles.length,6);
  assert.ok(cycles.every(c=>c.tokensPerPoint===null && c.observedTokens===null && c.changePercent===null));
});

test('不跨套餐或不同重置；没有本地 token 的增加不等于容量为零', async t => {
  const h=createHistory(rootFor(t)); t.after(()=>h.close());
  for (const [i,plan] of ['team','plus','plus'].entries()) {
    let base=i*60000;
    for (const [at,pct] of [[10,1],[500,2]]) {
      const w=sample(pct,base+60000,plan);
      h.recordQuota(account,owner,{...w,secondary:w.primary},base+at,base+at+1);
    }
    if(i!==2) record(h,base+300,100);
  }
  const {cycles}=await h.quotaCycles(account,owner);
  assert.equal(cycles.length,6);
  assert.ok(cycles.every(c=>c.changePercent===null));
  assert.ok(cycles.filter(c=>c.resetAt===new Date(180000).toISOString()).every(c=>c.tokensPerPoint===null));
});

test('管理服务仅落成功读数；重用账号 id 不泄漏旧身份，数据库故障不影响额度读取', async t => {
  const {createAdminService}=await import('../admin/service.mjs');
  const root=rootFor(t), dir=join(root,'accounts',account,'auth');
  mkdirSync(dir,{mode:0o700,recursive:true});
  const credential=workspace=>{
    const claims={sub:'synthetic', 'https://api.openai.com/auth':{chatgpt_user_id:'tester',chatgpt_account_id:workspace,chatgpt_plan_type:'team'}};
    writeFileSync(join(dir,'fixture.json'),JSON.stringify({type:'codex',account_id:workspace,access_token:'x.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.y',refresh_token:'fixture'}),{mode:0o600});
  };
  credential('first');
  let calls=0, fail=false, at=10;
  const options={root,now:()=>at++,accounts:()=>[{id:account,enabled:false,environment:{proxyPort:3434}}],checkAuthorized:async()=>true,
    readQuota:async()=>{calls++;if(fail) throw Object.assign(new Error(),{code:'network'});return sample(2,60000);}};
  const service=createAdminService(options), input={action:'usage',ids:[account]};
  assert.equal((await service.action(input)).results[0].error,null);
  fail=true;
  assert.ok((await service.action(input)).results[0].error);
  assert.equal((await service.quotaCycles(account)).cycles[0].samples,1);
  credential('second');
  assert.deepEqual(await service.quotaCycles(account),{cycles:[]});
  assert.equal(calls,2);
  await service.close();
  const broken=createAdminService(options); t.after(()=>broken.close());
  writeFileSync(join(root,'history.sqlite'),'not sqlite');
  fail=false;
  assert.equal((await broken.action(input)).results[0].error,null);
  await assert.rejects(broken.quotaCycles(account),{code:'history_unavailable'});
});

test('本机 GET 需要会话、CSRF 和单一账号参数', async t => {
  const root=rootFor(t), seen=[];
  const admin=createAdminServer({root,service:{finishLogins:async()=>{},close:async()=>{},quotaCycles:async id=>{seen.push(id);return {cycles:[]};}}});
  await new Promise(resolve=>admin.server.listen(0,'127.0.0.1',resolve)); t.after(()=>admin.close());
  const origin=new URL(admin.entryUrl).origin,url=origin+'/api/quota-cycles?account=local';
  assert.equal((await fetch(url)).status,401);
  const session=await fetch(origin+'/api/session',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({password:readFileSync(join(root,'admin-password.txt'),'utf8').trim()})});
  const cookie=session.headers.get('set-cookie').split(';')[0], {'csrf':csrf}=await session.json();
  assert.equal((await fetch(url,{headers:{cookie}})).status,401);
  const headers={cookie,'x-csrf-token':csrf};
  assert.equal((await fetch(url+'&account=two',{headers})).status,400);
  assert.deepEqual(await (await fetch(url,{headers})).json(),{cycles:[]});
  assert.deepEqual(seen,['local']);
});
