import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gateway } from './gateway.mjs';
import { createPolicy } from './policy.mjs';
import { observeBody } from './observe.mjs';
import { executorConnection, ownsExecutorSocket } from '../admin/executor-socket.mjs';

const msg = {id:'msg-test',type:'message',role:'assistant',content:[{type:'tool_use',id:'tool-1',name:'lookup',input:{}}],model:'gpt-test',stop_reason:'tool_use',usage:{input_tokens:2, output_tokens:3}};
const body = JSON.stringify({model:'gpt-test',max_tokens:100,messages:[{role:'user',content:'hi'}]});
const frame = obj => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;
const start = {type:'message_start',message:{...msg,content:[],stop_reason:null,usage:{input_tokens:2}}};
const delta = {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:3,cache_read_input_tokens:4,cache_creation_input_tokens:5,output_tokens_details:{thinking_tokens:1}}};
const stop = {type:'message_stop'};
const toolFrames = [
  {type:'content_block_start', index:0, content_block:msg.content[0]},
  {type:'content_block_delta', index:0, delta:{type:'input_json_delta', partial_json:'{}'}},
  {type:'content_block_stop', index:0},
];
async function fixture(t, handler, connector, identity = id=>id.repeat(16)) {
  const root = mkdtempSync(join(tmpdir(),'messages-fixture-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const rows = [], calls = [], history = [], results = [];
  let port = 19360;
  for (const id of ['alpha','beta']) {
    const target = createServer(async (req,res) => {
      let bytes = ''; for await (const c of req) bytes += c;
      calls.push({id, bytes, url:req.url, headers:req.headers}); handler(res,calls.length);
    });
    for (;;) {
      target.listen(port++, '127.0.0.1');
      try { await once(target,'listening'); break; } catch (e) { if(e.code !== 'EADDRINUSE' || port > 19499) throw e; }
    }
    rows.push({id,port:target.address().port,enabled:true});
    t.after(()=>{target.close();target.closeAllConnections();});
  }
  const proxy = gateway({root, accounts:()=>rows, identity, backendKey:id=>'backend-'+id,
    authorizeKey:(key,path)=> path === '/v1/messages' && key === 'fixed-private' ? 'alpha' : undefined,
    poolAuthorize:key=>key==='pool-private',allowFailover:()=>true,
    connectExecutor: connector === undefined ? (row,cb)=>{ const socket=connect(row.port,'127.0.0.1',()=>cb(null,socket)); } : connector,
    observeUsage:true,onRequest:r=>history.push(r),onResult:r=>results.push(r)});
  proxy.listen(0,'127.0.0.1'); await once(proxy,'listening');
  t.after(()=>{proxy.close();proxy.closeAllConnections();});
  const call = (path='messages', token='fixed-private',payload=body,extra={})=>fetch(`http://127.0.0.1:${proxy.address().port}/v1/${path}`,{
    method:'POST',body:payload,signal:AbortSignal.timeout(3000),headers:{authorization:`Bearer ${token}`,'content-type':'application/json','anthropic-version':'2023-06-01','anthropic-beta':'fixture','x-api-key':'ignored-entry','cookie':'ignored-cookie','x-session-id':'no-chat-rewrite'},...extra});
  return {calls,history,results,call};
}

test('固定账号 Messages：原始工具往返、beta 查询与协议头，池或探针 Key 不扩权', async t=>{
  const f = await fixture(t,res=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(msg)));
  for(const token of ['pool-private','launchcheck.fixture','launch.fixture','incorrect']) assert.equal((await f.call('messages',token)).status,401);
  for(const path of ['messages/count_tokens','messages?x=y']) assert.equal((await f.call(path)).status,404);
  assert.equal(f.calls.length,0); assert.equal(f.history.length,0);
  const first = await (await f.call('messages?beta=true')).json();
  const second = JSON.stringify({model:'gpt-test',messages:[{role:'assistant',content:first.content},{role:'user',content:[{type:'tool_result',tool_use_id:first.content[0].id,content:'synthetic result'}]}]});
  assert.deepEqual(await (await f.call('messages','fixed-private',second)).json(),msg);
  assert.deepEqual(f.calls.map(r=>[r.id,r.url,r.bytes]),[['alpha','/v1/messages?beta=true',body],['alpha','/v1/messages',second]]);
  for(const {headers:h} of f.calls){ assert.equal(h.authorization,'Bearer backend-alpha'); assert.equal(h['anthropic-version'],'2023-06-01');assert.equal(h['anthropic-beta'],'fixture');assert.equal(h['x-api-key'],undefined);assert.equal(h.cookie,undefined);assert.equal(h['x-session-id'],undefined); }
  assert.equal(f.history.length,2); assert.ok(f.history.every(r=>r.success && !r.retried && r.protocol==='messages' && r.inputTokens===2 && r.outputTokens===3));
  assert.ok(f.results.every(r=>r.completed && r.path==='/v1/messages'));
});

test('工具引用须匹配产生它的工作区；身份冲突不覆盖旧证据', async t=>{
  let owner='a'.repeat(64);
  const frames=[start,...toolFrames,delta,stop].map(frame).join('');
  const f=await fixture(t,res=>res.writeHead(200,{'content-type':'text/event-stream'}).end(frames),undefined,()=>owner);
  const result=JSON.stringify({model:'gpt-test',messages:[{role:'user',content:[{type:'tool_result',tool_use_id:'tool-1',content:'ok'}]}]});
  const follow=()=>f.call('messages','fixed-private',result);
  assert.equal((await follow()).status,409); assert.equal(f.calls.length,0);
  await (await f.call()).text(); assert.equal((await follow()).status,200);
  owner='b'.repeat(64); assert.equal((await follow()).status,409); assert.equal(f.calls.length,2);
  await (await f.call()).text(); assert.equal((await follow()).status,409);
  owner='a'.repeat(64); assert.equal((await follow()).status,409); assert.equal(f.calls.length,3);
});

test('缺少连接验证或仅有外部进程时，拒绝而不交付 HTTP',async t=>{
  for(const connection of [null,(row,cb)=>executorConnection(()=>undefined,row,cb)]){
    const f=await fixture(t,()=>assert.fail('不应收到 HTTP'),connection);
    assert.ok((await f.call()).status>=500);assert.equal(f.calls.length,0);
  }
});

test('执行器认证匹配受管子进程和当前已连接 TCP 对端，不接受仅监听同端口',async()=>{
  const socket={localAddress:'127.0.0.1',remoteAddress:'127.0.0.1',remotePort:19000,localPort:50422};
  for(const [line,ok] of [['n127.0.0.1:19000->127.0.0.1:50422',true],['n127.0.0.1:19000',false],['n127.0.0.1:19000->127.0.0.1:50423',false]]){
    assert.equal(await ownsExecutorSocket(902,socket,async (cmd,args)=>{
      if(cmd.endsWith('pgrep')){assert.deepEqual(args,['-P','902','-x','cli-proxy-api']);return {stdout:'1000\n'};}
      assert.ok(args.includes('1000') && args.includes('-sTCP:ESTABLISHED'));return {stdout:'p1000\n'+line+'\n'};
    }),ok);
  }
});

test('Messages 收到 429 保留拒绝且一次尝试，不换号',async t=>{
  const f=await fixture(t,res=>res.writeHead(429,{'retry-after':'7'}).end());
  const r=await f.call();assert.equal(r.headers.get('retry-after'),'7');assert.equal(r.status,429);await r.text();
  assert.deepEqual(f.calls.map(r=>r.id),['alpha']);assert.equal(f.history[0].retried,false);
});

test('Messages：客户端仅在真实 message_stop 后提前关闭才成功',async t=>{
  for(const complete of [false,true]){
    let closed;const upstreamClosed=new Promise(resolve=>{closed=resolve;});
    const bytes=[start,...toolFrames,delta,...(complete?[stop]:[])].map(frame).join('');
    const f=await fixture(t,res=>{res.once('close',closed);res.writeHead(200,{'content-type':'text/event-stream'});res.write(bytes);});
    const r=await f.call(); const reader=r.body.getReader();let received='';
    while(received.length<bytes.length){const {value}=await reader.read();received+=Buffer.from(value);}
    await reader.cancel();await upstreamClosed;
    const row=f.history[0];assert.equal(row.success,complete);assert.equal(row.errorType,complete?null:'client_aborted');assert.equal(row.inputTokens,11);assert.equal(row.cachedTokens,4);assert.equal(row.outputTokens,3);assert.equal(row.reasoningTokens,1);assert.equal(f.calls.length,1);
  }
});

test('错误帧、裸 message_stop、缺终止、截断及 [DONE] 都不是成功',()=>{
  for(const events of [[stop],[start,delta],[start,{type:'error',error:{type:'fixture'}},delta,stop],[start,{...delta,delta:{stop_reason:'max_tokens'}},stop],[start,delta,{type:'[DONE]'}]]){
    const o=observeBody('messages','text/event-stream');o.push(Buffer.from(events.map(frame).join('')));o.end();assert.ok(!o.state.completed || o.state.error || o.state.unconfirmed);
  }
});

test('Messages 的 TPM 预留计入 max_tokens，不借用其他协议的上限',()=>{
  const policy=createPolicy({config:{tpm:1000}});
  assert.equal(policy.spend({id:'alpha',path:'/v1/messages',body:Buffer.from(body)}),null);
  assert.equal(policy.spend({id:'alpha',path:'/v1/messages',body:Buffer.from('{"max_output_tokens":100}')} ).code,'budget_output_cap_required');
});
