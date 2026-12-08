import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdminService } from './service.mjs';
import { readTags } from './tags.mjs';

test('tag moves skip unrelated work, preserve same-account order and persist', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tag-save-'));
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const service = createAdminService({root, accounts: () => [{id:'alpha'}, {id:'beta'}],
    changeAccounts: async () => { started.resolve(); await gate.promise; return true; }});
  t.after(async () => { gate.resolve(); await service.close(); await rm(root,{recursive:true,force:true}); });
  const tag = (await service.action({action:'tag-create',name:'test'})).tags[0].id;
  const move = (ids, value=tag) => service.action({action:'tag-move',ids,tag:value});
  const slow = service.action({action:'disable',ids:['alpha']});
  await started.promise;
  const same = move(['alpha']);
  const start = performance.now();
  const timeout = setTimeout(() => gate.resolve(), 1200);
  try {
    await move(['beta']);
    t.diagnostic('beta save ms: '+(performance.now()-start).toFixed(1));
    assert.deepEqual(readTags(root)[0].members,['beta']);
    await move(['beta'],'');
    assert.deepEqual(readTags(root)[0].members,[]);
    await assert.rejects(move(['missing']),{code:'account_not_found'});
  } finally { clearTimeout(timeout); gate.resolve(); await Promise.all([slow,same]); }
  assert.deepEqual(readTags(root)[0].members,['alpha']);
});
