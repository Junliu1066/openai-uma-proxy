import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gateway } from './gateway.mjs';
import { createPolicy } from './policy.mjs';

const chat = '/v1/chat/completions';
const user = content => ({role:'user', content});
const answer = content => ({role:'assistant', content});
const batch = (...ids) => ({role:'assistant', content:null, tool_calls:ids.map(id =>
  ({type:'function', id, function:{name:'measure', arguments:'{ "units": 9007199254740993 }'}}))});
const result = id => ({role:'tool', tool_call_id:id, content:'confirmed:'+id});
const start = user('Keep the verified measurements and explain them.');
const next = user('Continue from the recorded results.');
const old = batch('old-one','old-two');
const history = [start, old, result('old-two'), result('old-one'), next];
const session = {'x-session-id':'visible-chat'};
const toolSettings = {tools:[{type:'function', function:{name:'measure', description:'Measure the next item',
  parameters:{type:'object', properties:{units:{type:'integer'}}}}}], tool_choice:'auto', parallel_tool_calls:true};
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

async function fixture(t, config = {}) {
  const dir = mkdtempSync(join(tmpdir(),'chat-resume-'));
  const servers = [], rows = [], calls = [], owners = {alpha:'owner-a1', beta:'owner-b1'};
  const keys = {alpha:'synthetic-a', beta:'synthetic-b'};
  const state = {reply:old, status:200};
  const records = [];
  let proxy;
  t.after(async () => {
    if (proxy) await close(proxy);
    await Promise.all(servers.map(close));
    rmSync(dir,{recursive:true});
  });
  for (const id of ['alpha','beta']) {
    const backend = createServer(async (req,res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push({id, owner:owners[id], path:req.url, body:Buffer.concat(chunks).toString(), auth:req.headers.authorization});
      const reply = state.reply;
      if (state.stream) {
        res.writeHead(200,{'content-type':'text/event-stream'});
        res.write('data: '+JSON.stringify({choices:[{index:0,delta:reply}]})+'\n\n');
        if (state.stream === 'complete') res.end('data: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n');
        else res.end(); // Bytes arrived, but no terminal choice or trusted call ID was observed.
        return;
      }
      const json = state.status >= 400 ? {error:{message:'fixture refusal'}} : req.url === chat ?
        {model:'fixture', choices:[{index:0, message:reply, finish_reason:reply.tool_calls?'tool_calls':'stop'}], usage:{prompt_tokens:170, completion_tokens:1, prompt_tokens_details:{cached_tokens:0}}} :
        {id:'resp_old', model:'fixture', status:'completed', output:[]};
      res.writeHead(state.status,{'content-type':'application/json'}).end(JSON.stringify(json));
    });
    for (let port=19304; ; port++) {
      backend.listen(port,'127.0.0.1');
      try { await once(backend,'listening'); break; }
      catch (e) { if (e.code !== 'EADDRINUSE' || port === 19330) throw e; }
    }
    servers.push(backend);
    rows.push({id, port:backend.address().port, enabled:true});
  }
  const policy=createPolicy({config});
  const boot = async () => {
    if (proxy) await close(proxy);
    proxy = gateway({root:dir, persistBindings:true, accounts:()=>rows, identity:id=>owners[id], backendKey:id=>keys[id],
      poolAuthorize:key=>['pool-one','pool-two'].includes(key), authorizeKey:key=>({fixedA:'alpha',fixedB:'beta'})[key],
      onRequest:r=>records.push(r), policy, recoveryConfig:{enabled:false}, qualityConfig:null});
    proxy.listen(0,'127.0.0.1');
    await once(proxy,'listening');
  };
  await boot();
  const send = async (messages, {key='pool-one',headers={},extra={},path=chat}={}) => {
    const body=JSON.stringify({model:'fixture', ...(path===chat ? {messages} : {}), ...extra},null,1);
    const response=await fetch(`http://127.0.0.1:${proxy.address().port}${path}`,{method:'POST',headers:{...headers,
      'content-type':'application/json',authorization:'Bearer '+key}, body, signal:AbortSignal.timeout(4000)});
    const stream=response.headers.get('content-type')?.startsWith('text/event-stream');
    return {status:response.status, json:stream?undefined:await response.json(), wire:stream?await response.text():undefined, body};
  };
  const snapshot = () => {
    const db=new DatabaseSync(join(dir,'task-bindings.sqlite'),{readOnly:true});
    try { return db.prepare('SELECT kind,key,task,account,owner FROM bindings ORDER BY kind,key').all(); }
    finally { db.close(); }
  };
  async function denied(messages,opts,status=409) {
    const before=calls.length;
    const r=await send(messages,opts);
    assert.equal(r.status,status,JSON.stringify(r.json));
    if (status===409) assert.equal(r.json.error.code,'unknown_response_owner');
    assert.equal(calls.length,before,'rejected before any upstream dispatch');
  }
  return {send,denied,boot,snapshot,calls,records,owners,rows,state,policy,db:()=>new DatabaseSync(join(dir,'task-bindings.sqlite'))};
}

for (const explicit of [false,true]) test(`closed tool history resumes once after owner replacement and restart; explicit session=${explicit}`,async t=>{
  const f=await fixture(t), options={headers:explicit?session:{}, extra:toolSettings};
  assert.equal((await f.send([start],options)).status,200);
  const original=f.snapshot();
  await f.boot();
  f.owners.alpha='owner-a2';
  f.state.reply=batch('new-one');
  const r=await f.send(history,options);
  assert.equal(r.status,200,JSON.stringify(r.json));
  assert.equal(r.json.usage.prompt_tokens_details.cached_tokens,0);
  assert.deepEqual(f.calls.map(c=>c.owner),['owner-a1','owner-a2']);
  const forwarded = JSON.parse(f.calls[1].body);
  assert.deepEqual(forwarded.messages,history);
  assert.deepEqual(forwarded.tools,toolSettings.tools);
  if (!explicit) assert.equal(f.calls[1].body,r.body);
  for (const row of original) assert.deepEqual(f.snapshot().find(b=>b.kind===row.kind && b.key===row.key),row,'old evidence not reassigned');
  await f.denied([result('old-one')],options);
  f.state.reply=answer('new output');
  await f.boot();
  assert.equal((await f.send([result('new-one')],options)).status,200,'new tool uses its proven owner');
  assert.equal(f.calls.length,3);
  assert.equal(f.records.at(-1).owner,'owner-a2');
  if (explicit) await f.denied([result('new-one')],{headers:{'x-session-id':'unrelated-chat'}});
});

test('ordinary assistant text can resume on an allowed new backend; unchanged owner keeps affinity',async t=>{
  const f=await fixture(t);
  f.state.reply=answer('first answer');
  assert.equal((await f.send([start])).status,200);
  const thread=[start,f.state.reply,next];
  f.state.reply=answer('next answer');
  assert.equal((await f.send(thread)).status,200);
  assert.equal(f.records[1].task,f.records[0].task);
  f.rows[0].enabled=false; f.owners.alpha='owner-a2';
  assert.equal((await f.send(thread)).status,200);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','alpha','beta']);
  assert.equal(f.calls.at(-1).auth,'Bearer synthetic-b');
  assert.notEqual(f.records.at(-1).task,f.records[0].task);
});

test('explicit text-only recovery keeps the new branch after restart without changing the cache key',async t=>{
  const f=await fixture(t), opts={headers:session,extra:{prompt_cache_key:'client-cache',temperature:0}};
  f.state.reply=answer('archived answer'); assert.equal((await f.send([start],opts)).status,200);
  const thread=[start,f.state.reply,next]; f.owners.alpha='owner-a2'; f.state.reply=answer('fresh answer');
  const r=await f.send(thread,opts); assert.equal(r.status,200); assert.equal(f.calls.at(-1).body,r.body);
  const branch=f.records.at(-1).task; assert.notEqual(branch,f.records[0].task);
  await f.boot(); const updated=[...thread,f.state.reply,next]; f.state.reply=batch('new-ref');
  assert.equal((await f.send(updated,opts)).status,200); assert.equal(f.records.at(-1).task,branch);
  assert.equal((await f.send([result('new-ref')],opts)).status,200);
});

test('an identity change at the last dispatch gate creates neither a branch nor a network request',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send([start],{headers:session})).status,200);
  const before=f.snapshot(); f.owners.alpha='owner-a2';
  const check=f.policy.spend.bind(f.policy);
  f.policy.spend = args => { const outcome=check(args); f.owners.alpha=null; return outcome; };
  await f.denied(history,{headers:session},503);
  assert.deepEqual(f.snapshot(),before);
});

test('explicit fixed API switch sends full client-owned history only to the selected account',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send([start],{key:'fixedA',headers:session})).status,200);
  f.state.reply=batch('fixed-b-tool');
  await f.denied([result('old-one')],{key:'fixedB',headers:session});
  assert.equal((await f.send(history,{key:'fixedB',headers:session})).status,200);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','beta']);
  assert.equal(f.calls[1].auth,'Bearer synthetic-b');
  assert.deepEqual(JSON.parse(f.calls[1].body).messages,history);
  await f.denied([result('old-one')],{key:'fixedB',headers:session});
  assert.equal((await f.send([result('fixed-b-tool')],{key:'fixedB',headers:session})).status,200);
});

test('a new pool key and an empty link namespace accept closed input but never an orphan',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send([start])).status,200);
  f.rows[0].enabled=false;
  await f.denied([result('old-one')],{key:'pool-two'});
  await f.denied([old,result('old-two'),result('old-one'),next],{key:'pool-two'});
  await f.denied(history,{key:'pool-two',extra:{tool_resources:{file_search:{vector_store_ids:['vs-old']}}}});
  f.state.reply=answer('explained');
  assert.equal((await f.send(history,{key:'pool-two'})).status,200);
  assert.deepEqual(f.calls.map(c=>c.id),['alpha','beta']);
  assert.deepEqual(JSON.parse(f.calls.at(-1).body).messages,history);
});

test('an ordinary standalone closed batch still works without a prior task or an owner change',async t=>{
  const f=await fixture(t);
  const input=[old,result('old-one'),result('old-two')];
  const response=await f.send(input); assert.equal(response.status,200);
  assert.equal(f.calls.length,1); assert.equal(f.calls[0].body,response.body);
});

test('unconfirmed, reference-only and account-bound inputs cannot take the fresh-history path',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send([start],{headers:session})).status,200);
  assert.equal((await f.send(null,{path:'/v1/responses',headers:session,extra:{input:'seed'}})).status,200);
  const original=f.snapshot(); f.owners.alpha='owner-a2';
  for (const messages of [[old,result('old-two'),result('old-one')], [start,old,result('old-one'),next],
    [start,result('old-one'),next], [start,old,result('old-one'),result('old-one'),next],
    [start,old,{role:'tool',tool_call_id:'old-one'},result('old-two'),next],
    [start,old,{role:'tool',tool_call_id:'old-one',content:null},result('old-two'),next],
    [start,batch('old-one','old-one'),result('old-one'),next],
    [...history,{role:'user',content:[{type:'image_url',image_url:{url:'https://fixture.invalid/media'}}]}],
    [...history,{role:'user',content:[{type:'file',file:{file_id:'file-private'}}]}],
    [start,{...old,reasoning_details:[{signature:'opaque'}]},result('old-two'),result('old-one'),next]]) {
    await f.denied(messages,{headers:session});
  }
  for (const extra of [{previous_response_id:'resp_old'},{conversation:'conv-old'},{background:true},{n:2},
    {tools:[{type:'file_search',vector_store_ids:['vs-old']}]}, {tool_resources:{file_search:{vector_store_ids:['vs-old']}}}]) {
    await f.denied(history,{headers:session,extra});
  }
  await f.denied(history,{headers:{...session,'x-codex-turn-state':'state'}});
  await f.denied(null,{headers:session,path:'/v1/responses',extra:{previous_response_id:'resp_old', input:'continue'}});
  await f.denied(history,{headers:session,key:'not-authorized'},401);
  f.owners.alpha=null;
  await f.denied(history,{headers:session},503);
  assert.deepEqual(f.snapshot(),original);
});

test('a stale explicit task alone does not establish the previous user task or assistant turn',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send([start],{headers:session})).status,200);
  f.owners.alpha='owner-a2';
  for (const messages of [[],[next],[user('  '),answer('summary'),next],[old,result('old-two'),result('old-one'),next]]) {
    await f.denied(messages,{headers:session});
  }
});

test('legacy rows without an owner remain unclaimed even with all message text present',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send([start],{headers:session})).status,200);
  const legacy=f.db();
  try { legacy.exec("UPDATE bindings SET owner=NULL WHERE kind='link'"); } finally { legacy.close(); }
  f.owners.alpha='owner-a2';
  const before=f.snapshot();
  await f.denied(history,{headers:session});
  assert.deepEqual(f.snapshot(),before);
});

test('upstream refusal preserves the old task and is not retried as another recovery',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send([start],{headers:session})).status,200);
  const original=f.snapshot(); f.owners.alpha='owner-a2'; f.state.status=400;
  assert.equal((await f.send(history,{headers:session})).status,400);
  assert.equal(f.calls.length,2);
  for (const row of original) assert.deepEqual(f.snapshot().find(b=>b.kind===row.kind && b.key===row.key),row);
  await f.denied([result('old-two')],{headers:session});
});

test('a stale parallel batch with conflicting tasks, mixed evidence or colliding output is not claimed',async t=>{
  const f=await fixture(t);
  f.state.reply=batch('left'); assert.equal((await f.send([start])).status,200);
  f.state.reply=batch('right'); assert.equal((await f.send([start])).status,200);
  f.owners.alpha='owner-a2';
  await f.denied([start,batch('left','right'),result('left'),result('right'),next]);
  await f.denied([start,batch('left','unknown'),result('left'),result('unknown'),next]);
  f.state.reply=batch('left');
  assert.equal((await f.send([start,batch('left'),result('left'),next])).status,200);
  await f.denied([result('left')]);
  f.owners.alpha='owner-a1';
  // The collision must not have given the newer call permission to use the old identity either.
  await f.denied([result('left')]);
});

test('same visible chat can resume through two consecutive identity replacements',async t=>{
  const f=await fixture(t), headers=session;
  assert.equal((await f.send([start],{headers})).status,200);
  f.owners.alpha='owner-a2'; f.state.reply=batch('second');
  assert.equal((await f.send(history,{headers})).status,200);
  const second=f.state.reply; f.owners.alpha='owner-a3'; f.state.reply=batch('third');
  const thread=[...history,second,result('second'),next];
  assert.equal((await f.send(thread,{headers})).status,200);
  f.state.reply=answer('finished');
  await f.denied([result('second')],{headers});
  assert.equal((await f.send([result('third')],{headers})).status,200);
  assert.deepEqual(f.calls.map(c=>c.owner),['owner-a1','owner-a2','owner-a3','owner-a3']);
});

for (const stream of ['complete','interrupted']) test(`recovery streams once and only terminal tool output becomes a continuation (${stream})`,async t=>{
  const f=await fixture(t);
  assert.equal((await f.send([start])).status,200);
  f.owners.alpha='owner-a2'; f.state.stream=stream; f.state.reply=batch('stream-tool');
  const r=await f.send(history,{extra:{stream:true,stream_options:{include_usage:true}}});
  assert.equal(r.status,200); assert.match(r.wire,/stream-tool/);
  assert.equal(f.calls.length,2);
  f.state.stream=null; f.state.reply=answer('final');
  if (stream==='complete') assert.equal((await f.send([result('stream-tool')])).status,200);
  else await f.denied([result('stream-tool')]);
});

test('a recovery attempt cannot escape a spent local gateway budget',async t=>{
  const f=await fixture(t,{rpm:1});
  assert.equal((await f.send([start])).status,200);
  f.owners.alpha='owner-a2';
  const original=f.snapshot();
  await f.denied(history,{},429);
  assert.deepEqual(f.snapshot(),original);
});
