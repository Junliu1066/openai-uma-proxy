import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {taskBindings} from '../pool/task-bindings.mjs';

test('independent selectors agree on the first account and failed changes roll back',async t=>{
  const root=mkdtempSync(join(tmpdir(),'uma-atomic-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const store=taskBindings(root);
  try {
    assert.throws(()=>store.atomic(()=>{store.put('task','key','key','rollback','a'.repeat(64));throw Error('rollback');}), /rollback/);
    assert.equal(store.get('task','key'),undefined);
    const script=`import {taskBindings} from ${JSON.stringify(new URL('../pool/task-bindings.mjs',import.meta.url).href)};
      const s=taskBindings(process.argv[1]);
      const id=s.atomic(()=>{
        const old=s.get('task','key');
        if(old)return old.account;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,35);
        s.put('task','key','key',process.argv[2],process.argv[2].slice(-1).repeat(64));return process.argv[2];
      });s.close();console.log(id);`;
    const replies=await Promise.all(Array.from({length:6},(_,i)=>promisify(execFile)(process.execPath,['--input-type=module','-e',script,root,'account-'+i])));
    assert.deepEqual([...new Set(replies.map(r=>r.stdout.trim()))],[store.get('task','key').account]);
  } finally {store.close();}
});
