import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {chatLinks} from './chat-links.mjs';
import {taskBindings} from './task-bindings.mjs';
import {observeBody} from './observe.mjs';

test('精确回复跨重启关联，重复回复、改写、压缩、不同密钥均不猜测，不保存原文',t=>{
  const root=mkdtempSync(join(tmpdir(),'chat-link-'));
  let db=taskBindings(root);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const text='private synthetic reply 中文';
  const finish=()=>{
    let id;
    const accept=chatLinks('auth',[]).observe(db,null,'alpha',task=>{id=task;},'a'.repeat(64));
    const ob=observeBody('chat_completions','text/event-stream',undefined,undefined,undefined,undefined,accept);
    for(const part of [text.slice(0,8),text.slice(8)])ob.push(Buffer.from('data: '+JSON.stringify({choices:[{delta:{content:part}}]})+'\n\n'));
    ob.push(Buffer.from('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
    assert.ok(id);return id;
  };
  const first=finish();
  db.close();db=taskBindings(root);
  const match=(content,auth='auth')=>chatLinks(auth,[{role:'assistant',content},{role:'user',content:'next'}]).resolve(db);
  assert.equal(match(text),first);
  assert.equal(match(text+'!'),undefined);
  assert.equal(match(text,'other'),undefined);
  assert.equal(chatLinks('auth',[{role:'user',content:text}]).resolve(db),undefined);
  assert.notEqual(finish(),first);
  assert.equal(match(text),undefined);
  assert.ok(!readFileSync(join(root,'task-bindings.sqlite')).includes(text));
});

test('并行工具精确关联，混合两个任务的 ID 时拒绝合并，晚到的回复不覆盖已换账号',()=>{
  const db=taskBindings();
  function remember(task,ids) {
    const accept=chatLinks('auth',[]).observe(db,task,'alpha',()=>{},'a'.repeat(64));
    const ob=observeBody('chat_completions','application/json',undefined,undefined,undefined,undefined,accept);
    ob.push(Buffer.from(JSON.stringify({choices:[{message:{tool_calls:ids.map(id=>({id}))},finish_reason:'tool_calls'}]})));ob.end();
  }
  const match=ids=>chatLinks('auth',[{role:'assistant',tool_calls:ids.map(id=>({id}))},...ids.map(tool_call_id=>({role:'tool',tool_call_id}))]).resolve(db);
  remember('a',['one','two']);remember('b',['three']);
  assert.equal(match(['two','one']),'a');
  assert.equal(match(['one','three']),undefined);
  assert.equal(match(['unknown']),undefined);
  db.put('task','a','a','beta','b'.repeat(64));remember('a',['late']);
  assert.equal(db.get('task',match(['late'])).account,'beta');
});

test('依赖原账号的长会话逐条核对归属，累计数量不会造成假缺失',()=>{
  const db=taskBindings();
  const messages=[];
  for (let count=1;count<=500;count++) {
    const id='call-'+count;
    const message={role:'assistant',tool_calls:[{id}]};
    const observe=chatLinks('auth',[]).observe(db,'task','alpha',()=>{},'owner-alpha');
    observe({choices:[{message,finish_reason:'tool_calls'}]},false);
    messages.push(message,{role:'tool',tool_call_id:id,content:'result'});
    if (![128,129,500].includes(count)) continue;
    const links=chatLinks('auth',messages);
    assert.equal(links.toolContinuation,true);
    assert.equal(links.owners(db).length,count);
    assert.equal(links.resolve(db),'task');
  }
  messages.push({role:'tool',tool_call_id:'unknown',content:'unverified'});
  assert.equal(chatLinks('auth',messages).resolve(db),undefined);
});

test('历史扩容不放宽单批并行上限，也不把缺失或签名引用当作完整输入', () => {
  const db = taskBindings();
  const assistant = { role: 'assistant', tool_calls: Array.from({ length: 129 }, (_, i) => ({ id: `oversized-${i}` })) };
  const links = chatLinks('auth', [assistant]);
  assert.equal(links.toolContinuation, true);
  assert.deepEqual(links.owners(db), [undefined]);
  assert.equal(links.resolve(db), undefined);
  const plain = message => typeof message.content === 'string' && !message.reasoning_details;
  const batch = { role: 'assistant', tool_calls: [{ id: 'old', type: 'function', function: { name: 'read', arguments: '{}' } }] };
  const result = { role: 'tool', tool_call_id: 'old', content: 'done' };
  for (const field of ['reasoning', 'reasoning_text', 'reasoning_content']) {
    const withReasoning = value => chatLinks('auth', [{ ...batch, [field]: value }, result], plain, { recoverable: true });
    assert.equal(withReasoning('plain text').portable, true);
    assert.equal(withReasoning({ signature: 'private' }).portable, false);
  }
});

test('累计归属核验到绑定库上限为止，超限不截取部分引用放行', () => {
  const messages = Array.from({ length: 4096 }, (_, i) => ({ role: 'tool', tool_call_id: `tool-${i}` }));
  const db = taskBindings();
  assert.equal(chatLinks('auth', messages).owners(db).length, messages.length);
  messages.push({ role: 'tool', tool_call_id: 'overflow' });
  const over = chatLinks('auth', messages);
  assert.equal(over.portable, false);
  assert.equal(over.toolContinuation, true);
  assert.deepEqual(over.owners(db), [undefined]);
});

test('压缩后的已完成批次不阻断新批次，未完成的并行调用仍须一起核对',()=>{
  const call=id=>({id,type:'function',function:{name:'read',arguments:'{}'}});
  const result=id=>({role:'tool',tool_call_id:id,content:'done'});
  const messages=[
    {role:'assistant',tool_calls:[call('old')]},
    {role:'assistant',tool_calls:[call('one'),call('two')]},
    result('one'),result('old'),
  ];
  const links=chatLinks('auth',messages,message=>typeof message.content==='string');
  assert.equal(links.portable,false);
  assert.equal(links.toolContinuation,true);
  assert.equal(links.owners(taskBindings()).length,2);
});
