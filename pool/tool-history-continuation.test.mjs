import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { gateway } from './gateway.mjs';

const user = {role:'user',content:'继续'};
const text = content => ({role:'assistant',content});
const batch = (...ids) => ({role:'assistant',content:null,tool_calls:ids.map(id =>
  ({id,type:'function',function:{name:'lookup',arguments:'{ "n": 9007199254740993 }'}}))});
const result = id => ({role:'tool',tool_call_id:id,content:'fixture output '+id});

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'chat-history-fixture-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const calls = [], records = [];
  let answer, owner = 'fixture-owner';
  const upstream = createServer(async (req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(Buffer.concat(chunks).toString());
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[
      {message:answer,finish_reason:answer.tool_calls?'tool_calls':'stop'}]}));
  });
  const close = server => t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  for (let port=19340;;port++) {
    upstream.listen(port,'127.0.0.1');
    try { await once(upstream,'listening');break; }
    catch (e) { if (e.code!=='EADDRINUSE' || port===19360) throw e; }
  }
  close(upstream);
  const proxy = gateway({root,persistBindings:true,poolAuthorize:k=>k==='fixture',
    identity:()=>owner,backendKey:()=>'a'.repeat(64),
    accounts:()=>[{id:'alpha',enabled:true,port:upstream.address().port}],
    recoveryConfig:{enabled:false},qualityConfig:null,onRequest:r=>records.push(r)});
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');close(proxy);
  async function post(messages, reply = text('fixture response '+calls.length), headers = {}) {
    answer=reply;
    const body = JSON.stringify({model:'fixture',messages},null,1);
    const before = calls.length;
    const response = await fetch(`http://127.0.0.1:${proxy.address().port}/v1/chat/completions`,{
      method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json',...headers},
      body,signal:AbortSignal.timeout(5000)});
    const json = await response.json();
    if (response.status===200) {
      assert.equal(calls.length,before+1);
      assert.equal(calls.at(-1),body);
    } else assert.equal(calls.length,before,'拒绝前不得派发');
    return {status:response.status,json,record:records.at(-1)};
  }
  async function accept(messages,reply) {
    const {status,json,record}=await post(messages,reply);
    assert.equal(status,200,JSON.stringify({routeReason:record.routeReason,code:json.error?.code}));
    return record;
  }
  async function deny(messages,reason,headers) {
    const {status,json,record}=await post(messages,undefined,headers);
    assert.equal(status,409);assert.equal(json.error.code,'unknown_response_owner');
    assert.equal(record.routeReason,reason);
  }
  return {root,accept,deny,setOwner:value=>{owner=value;}};
}

for (const shape of ['reasoning_content','interleaved','unfinished']) {
  test(`同账号两个任务：已闭环旧工具不参与当前批次归属 (${shape})`, async t=>{
    const f=await fixture(t);
    const old=batch('old-1','old-2'), current=batch('current-1','current-2');
    const first=await f.accept([user],old);
    const second=await f.accept([user],current);
    assert.ok(first.task && second.task);assert.notEqual(first.task,second.task);
    const prefix=shape==='reasoning_content' ? [{...old,reasoning_content:'合成推理文本'},result('old-1'),result('old-2')]
      : [old,result('old-1'),text('中间进度'),result('old-2')];
    const messages=[user,...prefix,user,current,result('current-2')];
    if (shape!=='unfinished') messages.push(result('current-1'));
    const next=await f.accept(messages);
    assert.equal(next.task,second.task);assert.equal(next.routeReason,'tool/stay');
  });
}

test('当前并行任务冲突、缺失、身份切换和旧库缺证均拒绝；不透明状态不裁剪历史',async t=>{
  const f=await fixture(t);
  const a=batch('a'),b=batch('b');
  await f.accept([user],a);await f.accept([user],b);
  await f.deny([batch('a','b'),result('a'),text('说明'),result('b')],'owner_ambiguous');
  await f.deny([a,result('a'),batch('b','unknown'),result('b')],'owner_missing');
  await f.deny([batch('b','unknown'),result('unknown'),result('b')],'owner_missing');
  await f.deny([a,result('a'),result('orphan')],'owner_missing');
  await f.deny([a,b,result('a'),result('b')],'owner_ambiguous');
  await f.deny([a,result('a'),a,result('a'),b,result('b')],'owner_ambiguous');
  for (const fields of [{reasoning_content:{id:'remote'}},{reasoning_details:[{signature:'fixture'}]}]) {
    await f.deny([{...a,...fields},result('a'),b,result('b')],'owner_ambiguous');
  }
  await f.deny([a,result('a'),b,result('b')],'owner_ambiguous',{'x-codex-turn-state':'synthetic'});
  f.setOwner('replacement');await f.deny([b,result('b')],'owner_changed');
  f.setOwner('fixture-owner');
  const db=new DatabaseSync(join(f.root,'task-bindings.sqlite'));
  try { db.exec("UPDATE bindings SET owner=NULL WHERE kind='link'"); } finally { db.close(); }
  await f.deny([a,result('a'),b,result('b')],'owner_legacy');
});

test('普通助手文本重复不证明任务；128 项当前工具可续，129 项拒绝', async t=>{
  const f=await fixture(t);
  const shared=text('相同的普通回复');
  await f.accept([user],shared);await f.accept([user],shared);
  await f.deny([shared,user],'owner_ambiguous');
  const ids=Array.from({length:128},(_,i)=>'cap-'+i);
  const owner=await f.accept([user],batch(...ids));
  assert.equal((await f.accept([batch(...ids),...ids.map(result)])).task,owner.task);
  const closed=Array.from({length:129},(_,i)=>'closed-'+i).flatMap(id=>[batch(id),result(id)]);
  assert.equal((await f.accept([...closed,batch(...ids),...ids.map(result)])).task,owner.task);
  const tooMany=[...ids,'cap-over'];
  await f.deny([batch(...tooMany),...tooMany.map(result)],'owner_missing');
});
