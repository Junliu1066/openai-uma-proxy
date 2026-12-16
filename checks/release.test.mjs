import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compare, inventory } from './release.mjs';

test('安装核对拒绝遗漏、旧版残留和同名覆盖，不读凭据或测试产物', t => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-inventory-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  for (const d of ['.pool-state','pool','admin','runtime','checks','node_modules']) mkdirSync(join(root,d));
  for (const f of ['.pool-state/accounts.json','pool/a.test.mjs','checks/fixture.json','node_modules/module.js',
    'pool/a.mjs','admin/b.mjs','package.json']) writeFileSync(join(root,f),'one');
  const expected = inventory(root);
  assert.deepEqual([...expected.keys()].sort(), ['admin/b.mjs','package.json','pool/a.mjs']);
  writeFileSync(join(root,'admin/b.mjs'),'two');
  writeFileSync(join(root,'runtime/new.mjs'),'new');
  expected.set('pool/old.mjs','old');
  assert.deepEqual(compare(expected,inventory(root)), {missing:['pool/old.mjs'],changed:['admin/b.mjs'],extra:['runtime/new.mjs']});
  symlinkSync('../.pool-state/accounts.json',join(root,'pool/link.json'));
  assert.throws(() => inventory(root), /拒绝链接/);
});
