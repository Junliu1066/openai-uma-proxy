import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bindingPreflight } from './binding-preflight.mjs';

function fixture(t, sql) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'binding-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'task-bindings.sqlite');
  if (sql) {
    const db = new DatabaseSync(file);
    try { db.exec(sql); } finally { db.close(); }
    chmodSync(file, 0o600);
  }
  return { root, file };
}
const key = 'a'.repeat(64), owner = 'b'.repeat(64);
const schema = 'CREATE TABLE bindings(kind TEXT,key TEXT,task TEXT,account TEXT,owner TEXT)';

test('缺库不创建文件，缺表不创建表', t => {
  const {root} = fixture(t);
  assert.deepEqual(bindingPreflight(root), {status:'no_database'});
  assert.deepEqual(readdirSync(root), []);
  const other = fixture(t, 'CREATE TABLE unrelated(x)');
  const before = readFileSync(other.file);
  assert.deepEqual(bindingPreflight(other.root), {status:'no_table'});
  assert.deepEqual(readFileSync(other.file), before);
  assert.deepEqual(readdirSync(other.root), ['task-bindings.sqlite']);
});

test('旧 schema 只统计，不补列、不改库', t => {
  const {root,file} = fixture(t, `CREATE TABLE bindings(kind,key,task,account); INSERT INTO bindings VALUES ('task','${key}','${key}','alice')`);
  const before = readFileSync(file);
  const report = bindingPreflight(root);
  assert.equal(report.hasOwnerColumn,false);
  assert.deepEqual(report.byKind.task,{ownerPresent:0,missingOwner:1,ambiguous:0,invalid:0});
  assert.deepEqual(readFileSync(file), before);
});

test('歧义、无 owner、字段异常及未知类型分类互斥，不公开行内容', t => {
  const {root} = fixture(t, `${schema}; INSERT INTO bindings VALUES
    ('link','${key}','','',NULL),('link','${key}','${key}','',NULL),('link','${key}','','','wrong'),
    ('response','${key}','','alice','${owner}'),('response','${key}','','alice',''),
    ('task','${key}','wrong-task','alice',NULL),('task','${key}','${key}','alice','malformed'),
    ('other','${key}','','',NULL)`);
  const {byKind,unknownKind} = bindingPreflight(root);
  assert.deepEqual(byKind.link,{ownerPresent:0,missingOwner:1,ambiguous:1,invalid:1});
  assert.deepEqual(byKind.response,{ownerPresent:1,missingOwner:1,ambiguous:0,invalid:0});
  assert.deepEqual(byKind.task,{ownerPresent:0,missingOwner:0,ambiguous:0,invalid:2});
  assert.equal(unknownKind,1);
  assert.doesNotMatch(JSON.stringify(byKind), /alice|aaaaa|bbbbb/);
});

for (const sql of ['CREATE TABLE bindings(odd)','CREATE VIEW bindings AS SELECT 1 AS kind']) {
  test(`不支持的表结构不报告零风险：${sql}`, t => {
    assert.throws(() => bindingPreflight(fixture(t, sql).root));
  });
}
test('损坏文件返回非零，stdout 不给部分统计，stderr 不含路径和数据', t => {
  const {root,file} = fixture(t);
  writeFileSync(file,'secret-fixture-value',{mode:0o600});
  const cli = fileURLToPath(new URL('./binding-preflight.mjs',import.meta.url));
  const run = spawnSync(process.execPath,[cli,root],{encoding:'utf8'});
  assert.equal(run.status,1); assert.equal(run.stdout,'');
  assert.match(run.stderr,/无法预检/); assert.ok(!run.stderr.includes(root));
  assert.ok(!run.stderr.includes('secret-fixture-value'));
});
test('不跟随目录、祖先或库链接，拒绝硬链接和非私有权限', t => {
  const good = fixture(t,schema), dest = fixture(t);
  symlinkSync(good.root,join(dest.root,'alias'));
  assert.throws(() => bindingPreflight(join(dest.root,'alias')));
  mkdirSync(join(good.root,'nested'),{mode:0o700});
  assert.throws(() => bindingPreflight(join(dest.root,'alias','nested')));
  symlinkSync(good.file,dest.file);
  assert.throws(() => bindingPreflight(dest.root));
  chmodSync(good.file,0o644);
  assert.throws(() => bindingPreflight(good.root));
  chmodSync(good.file,0o600);
  linkSync(good.file,join(dest.root,'hard'));
  assert.throws(() => bindingPreflight(good.root));
  const shared = fixture(t); mkdirSync(join(shared.root,'nested'),{mode:0o700});
  chmodSync(shared.root,0o777);
  assert.throws(() => bindingPreflight(join(shared.root,'nested')));
  const unsafe = fixture(t,schema); chmodSync(unsafe.root,0o755);
  assert.throws(() => bindingPreflight(unsafe.root));
});
for (const suffix of ['-wal','-shm','-journal']) {
  test(`旁文件 ${suffix} 存在或是悬空链接时不打开数据库`, t => {
    const a = fixture(t,schema), b = fixture(t);
    writeFileSync(a.file+suffix,'synthetic',{mode:0o600});
    symlinkSync(join(b.root,'missing'),b.file+suffix);
    assert.throws(() => bindingPreflight(a.root));
    assert.throws(() => bindingPreflight(b.root));
    assert.equal(readFileSync(a.file+suffix,'utf8'),'synthetic');
  });
}
