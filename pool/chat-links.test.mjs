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
    const accept=chatLinks('auth',[]).observe(db,null,'alpha',task=>{id=task;});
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
    const accept=chatLinks('auth',[]).observe(db,task,'alpha',()=>{});
    const ob=observeBody('chat_completions','application/json',undefined,undefined,undefined,undefined,accept);
    ob.push(Buffer.from(JSON.stringify({choices:[{message:{tool_calls:ids.map(id=>({id}))},finish_reason:'tool_calls'}]})));ob.end();
  }
  const match=ids=>chatLinks('auth',[{role:'assistant',tool_calls:ids.map(id=>({id}))},...ids.map(tool_call_id=>({role:'tool',tool_call_id}))]).resolve(db);
  remember('a',['one','two']);remember('b',['three']);
  assert.equal(match(['two','one']),'a');
  assert.equal(match(['one','three']),undefined);
  assert.equal(match(['unknown']),undefined);
  db.put('task','a','a','beta');remember('a',['late']);
  assert.equal(db.get('task',match(['late'])).account,'beta');
});
