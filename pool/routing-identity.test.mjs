import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { routingIdentity } from './accounts.mjs';
import { gateway } from './gateway.mjs';
import { createHealth } from './health.mjs';
import { createPolicy } from './policy.mjs';
import { startRecovery } from './recovery.mjs';
import { DatabaseSync } from 'node:sqlite';
import { taskBindings } from './task-bindings.mjs';
const hash = (prefix,id) => createHmac('sha256','pool').update(prefix+id).digest('hex');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'uma-routing-owner-'));
  const id = 'fixture', dir = join(root, 'accounts', id, 'auth');
  t.after(() => rmSync(root, { recursive:true, force:true }));
  function credentials(workspace, { user = 'fixture-user', token = 'a', selected = false, alias = id } = {}) {
    const destination = join(root, 'accounts', alias, 'auth');
    const claims = {
      sub: 'fixture-sub',
      'https://api.openai.com/auth': { chatgpt_user_id:user, chatgpt_account_id:workspace, chatgpt_plan_type:'team' },
    };
    mkdirSync(destination, { recursive:true, mode:0o700 });
    const next = join(destination, '.next');
    writeFileSync(next, JSON.stringify({
      type:'codex', account_id:workspace, refresh_token:'fixture-refresh', uma_workspace_selected:selected,
      access_token:token + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.c',
    }), { mode:0o600 });
    renameSync(next, join(destination, 'fixture.json'));
  }
  return {root,id,dir,credentials};
}

async function listen(t, server, candidates = [0]) {
  for (const port of candidates) {
    server.listen(port, '127.0.0.1');
    try { await once(server, 'listening'); }
    catch (error) { if (error.code === 'EADDRINUSE') continue; throw error; }
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return server.address().port;
  }
  throw new Error('Fixture ports unavailable');
}

test('pool and rotated fixed keys continue only within their original identity', async t => {
  const { root, id, dir, credentials } = fixture(t);
  credentials('first');
  const file = join(root,'task-bindings.sqlite');
  writeFileSync(file,'',{mode:0o600});
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE bindings(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,key TEXT NOT NULL,task TEXT NOT NULL,account TEXT NOT NULL,UNIQUE(kind,key))');
  const add = old.prepare('INSERT INTO bindings(kind,key,task,account) VALUES(?,?,?,?)');
  const legacyTask = hash('uma/session/v1/','legacy-task');
  add.run('task',legacyTask,legacyTask,id);
  add.run('response',hash('uma/response/v1/','resp_legacy'),legacyTask,id);
  add.run('link',hash('chat-link/v1/reply\0','legacy-reply'),legacyTask,'');
  add.run('link',hash('chat-link/v1/tool\0','ambiguous-tool'),'','');
  const legacyTool = hash('chat-link/v1/tool\0','legacy-call');
  add.run('link',legacyTool,legacyTask,'');
  old.close();
  const calls = [], records = [];
  let waiting, received;
  const entered = new Promise(resolve => { received = resolve; });
  const upstream = await listen(t, createServer(async (req,res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push(body);
    const num = calls.length;
    if (body.input === 'defer') await new Promise(resolve => { waiting = resolve; received(); });
    res.setHeader('content-type','application/json');
    if (body.messages) {
      const call = body.messages[0]?.content === '目标、已确认结果与剩余工作' ? 'handoff-call' : 'call-fixture';
      res.end(JSON.stringify({ choices: [{ index:0, message:{ tool_calls:[{id:call}] }, finish_reason:'tool_calls' }] }));
    } else if (body.input === 'defer') {
      res.writeHead(403).end(JSON.stringify({error:{code:'model_access_denied'}}));
    } else {
      res.end(JSON.stringify({id:'resp_'+num,object:'response',status:'completed',model:'fixture-model',output:[]}));
    }
  }), Array.from({length:10}, (_,i) => 19360 + i));
  const rows = [{id,enabled:true,port:upstream}];
  const proxy = gateway({ root, accounts:() => rows, backendKey:() => 'synthetic-backend-key',
    authorizeKey:key => ['fixed-first','fixed-second'].includes(key) ? id : null,
    poolAuthorize:key => key === 'pool', onRequest:row=>records.push(row), persistBindings:true, qualityConfig:null,
    recoveryConfig:{enabled:false}, policy:createPolicy({config:{}}) });
  const port = await listen(t,proxy);
  function send(key, body, session, path = 'responses') {
    return fetch('http://127.0.0.1:'+port+'/v1/'+path, {method:'POST', signal:AbortSignal.timeout(2500),
      headers:{authorization:'Bearer '+key,'content-type':'application/json',...(session && {'x-session-id':session})},
      body:JSON.stringify({model:'fixture-model',input:'start', ...body})});
  }
  async function reject(...args) {
    const before = calls.length;
    const res = await send(...args);
    assert.equal(res.status,409);
    const {error} = await res.json();
    assert.equal(error.code,'unknown_response_owner');
    assert.equal(calls.length,before);
    assert.equal(res.headers.get('x-should-retry'),'false');
    return error;
  }
  const first = routingIdentity(root,id);
  const poolParent = (await (await send('pool',{},'old-task')).json()).id;
  const fixedParent = (await (await send('fixed-first',{})).json()).id;
  credentials('first',{token:'b'});
  assert.equal(routingIdentity(root,id),first);
  assert.equal((await send('pool',{previous_response_id:poolParent}, 'old-task')).status,200);
  assert.equal((await send('fixed-second',{previous_response_id:fixedParent})).status,200);
  const messages = [{role:'user',content:'start'}];
  const chat = await send('pool',{messages},'old-chat','chat/completions');
  await chat.json();
  const delayed = send('pool',{input:'defer'});
  await Promise.race([entered, delayed.then(() => assert.fail('Deferred request did not reach its backend'))]);
  credentials('second',{selected:true});
  assert.notEqual(routingIdentity(root,id),first);
  waiting();
  assert.equal((await delayed).status,403);
  await reject('pool',{previous_response_id:poolParent},'old-task');
  await reject('pool',{input:'full context'},'old-task');
  await reject('pool',{input:[{type:'function_call_output',call_id:'opaque'}]},'old-task');
  await reject('fixed-second',{previous_response_id:fixedParent});
  await reject('pool',{n:2,messages:[...messages,{role:'assistant',tool_calls:[{id:'call-fixture'}]},
    {role:'tool',tool_call_id:'call-fixture',content:'output'}]},'old-chat','chat/completions');
  const newSession = await send('pool',{},'new-task');
  assert.equal(newSession.status,200);
  const newParent = (await newSession.json()).id;
  rmSync(dir,{recursive:true});
  credentials('second',{selected:true});
  await reject('pool',{previous_response_id:newParent},'new-task');

  assert.equal(records.at(-1).routeReason,'owner_changed');
  await reject('pool',{previous_response_id:'resp_legacy'});
  assert.equal(records.at(-1).routeReason,'owner_legacy');
  await reject('pool',{},'legacy-task');
  const text = {messages:[{role:'assistant',content:'legacy-reply'},{role:'user',content:'continue'}]};
  await reject('pool',text,null,'chat/completions');
  assert.equal(records.at(-1).routeReason,'owner_legacy');
  assert.equal((await send('pool',text,'fresh-chat','chat/completions')).status,200);
  for (const [ids,reason] of [[['missing'],'owner_missing'],[['call-fixture','missing'],'owner_missing'],[['ambiguous-tool'],'owner_ambiguous']]) {
    await reject('pool',{messages:ids.map(tool_call_id=>({role:'tool',tool_call_id,content:'output'}))},'fresh-chat','chat/completions');
    assert.ok(records.at(-1).routeReason.endsWith(reason));
  }
  const result = {role:'tool',tool_call_id:'legacy-call',content:'已有结果'};
  const oldMessages = [{role:'assistant',tool_calls:[{id:'legacy-call'}]},result,{role:'user',content:'更新'}];
  const legacyError = await reject('pool',{messages:oldMessages},null,'chat/completions');
  assert.equal(records.at(-1).routeReason,'owner_legacy');
  assert.match(legacyError.message,/旧.*没有.*账号身份/);
  assert.match(legacyError.message,/新建会话/);
  const handoff = [{role:'user',content:'目标、已确认结果与剩余工作'}];
  const fresh = await send('pool',{messages:handoff},null,'chat/completions');
  assert.equal(fresh.status,200);
  assert.deepEqual(calls.at(-1).messages,handoff);
  const assistant = (await fresh.json()).choices[0].message;
  const next = [...handoff,{role:'assistant',...assistant},{role:'tool',tool_call_id:'handoff-call',content:'新结果'}];
  assert.equal((await send('pool',{messages:next},null,'chat/completions')).status,200);
  assert.deepEqual(calls.at(-1).messages,next);
  renameSync(join(dir,'fixture.json'),join(root,'saved-fixture'));
  const before = calls.length;
  for (const key of ['pool','fixed-first']) {
    const denied = await send(key,{},'unreadable');
    assert.equal(denied.status,503);
    assert.equal(denied.headers.get('x-should-retry'),null);
    assert.equal((await denied.json()).error.code,'identity_unavailable');
    assert.equal(records.at(-1).routeReason,'owner_unavailable');
  }
  assert.equal(calls.length,before);
  const store = taskBindings(root);
  assert.equal(store.get('task',hash('uma/session/v1/','unreadable')),undefined);
  assert.deepEqual(store.get('task',legacyTask),{task:legacyTask,account:id});
  assert.deepEqual(store.get('link',legacyTool),{task:legacyTask,account:''});
  store.close();
});

test('health isolates workspaces, ignores late probe results, and preserves unproven shared limits', async t => {
  const { root,id,credentials } = fixture(t);
  let time = 1000;
  const model = 'fixture-model';
  const now = () => time;
  const rate = {reason:'rate',until:1500};
  const legacy = createHealth({root,now});
  legacy.recordFailure(id,model,rate);
  credentials('first');
  const health = createHealth({root,now});
  health.recordFailure(id,model,rate);
  time = 2000;
  assert.equal(health.beginTrial(id,model),null);
  assert.equal(health.beginProbe(id,model),null);
  credentials('third',{alias:'other'});
  health.recordFailure('other',model,rate);
  assert.equal(health.beginTrial('other',model),null);
  assert.equal(health.beginProbe('other',model),null);
  assert.deepEqual(health.snapshot().map(row => row.reason),['rate','rate']);

  const separate = fixture(t);
  separate.credentials('first');
  const ownerHealth = createHealth({root:separate.root,now});
  const modelFailure = {reason:'overload',until:2000};
  ownerHealth.recordFailure(id,model,modelFailure);
  let release, received;
  const entered = new Promise(resolve => { received = resolve; });
  let sends = 0;
  const probe = async () => {
    sends++;
    await new Promise(resolve => { release = resolve; received(); });
    return {success:true,status:200,model,answer:'5'};
  };
  const recovery = startRecovery({ health:ownerHealth, accounts:() => [{id,port:19000,enabled:true}],
    probe, config:{enabled:true,accounts:[id],models:[model],intervalMs:60000} });
  t.after(() => recovery.stop());
  const inFlight = recovery.runOnce();
  await Promise.race([entered, inFlight.then(() => assert.fail('Scheduled probe did not run'))]);
  separate.credentials('second');
  assert.equal(ownerHealth.allowed(id,model),true);
  assert.equal((await recovery.manual(id,model)).restored,false);
  assert.equal(sends,1);
  ownerHealth.recordFailure(id,model,{reason:'model'});
  release();
  await inFlight;
  assert.deepEqual(ownerHealth.snapshot().map(row => row.reason),['model']);
  separate.credentials('first');
  assert.deepEqual(ownerHealth.snapshot().map(row => row.reason),['overload']);

  ownerHealth.recordFailure(id,model,{reason:'rate',until:time});
  separate.credentials('second');
  assert.equal(ownerHealth.beginTrial(id,model),null);
  assert.equal(ownerHealth.beginProbe(id,model),null);
  assert.ok(ownerHealth.snapshot().some(row => row.reason === 'rate'));
  separate.credentials('third',{alias:'other'});
  ownerHealth.recordFailure('other',model,rate);
  assert.equal(ownerHealth.beginTrial('other',model),null);
  assert.equal(ownerHealth.beginProbe('other',model),null);
});
