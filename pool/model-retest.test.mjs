import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createHealth, failureOf } from './health.mjs';
import { healthStore } from './health-store.mjs';
import { createQualityProbe } from './quality.mjs';
import { startRecovery } from './recovery.mjs';

const id = 'alpha', model = 'fixture-model', owner = 'a'.repeat(64), since = 1_700_000_000_000;
const complete = () => ({ status: 'completed', model, output: [{ type: 'message', role: 'assistant',
  content: [{ type: 'output_text', text: '5' }] }] });

function setup(t, { catalog, reserve, reply } = {}) {
  const row = { id, port: 18450, enabled: true };
  const s = { row, owner, clock: since, revision: 'v1', instance: {}, listings: 0, reservations: 0, sends: 0, releases: 0 };
  const now = () => s.clock, accounts = () => [row];
  const health = createHealth({ identity: () => s.owner, now });
  health.recordFailure(id, model, failureOf(400, { error: { code: 'model_not_found' } }));
  s.health = health;
  s.clock += 60_000;
  const probe = createQualityProbe({ accounts, backendKey: () => 'fixture', capture: health.capture, now,
    onLimit: health.recordFailure, beginLimit: health.beginLimit,
    reserveProbe() { s.reservations++; return reserve ? reserve(s) : () => s.releases++; },
    async fetchImpl() { s.sends++; return reply ? reply(s) : Response.json(complete()); },
  });
  const worker = startRecovery({ health, accounts, probe, revision: () => s.revision,
    config: { enabled: true, accounts: [id], models: [model], intervalMs: 60_000 }, schedule: () => null,
    modelRecovery: { instance: () => s.instance, async catalog() {
      s.listings++;
      const result = await catalog?.(s);
      return result?.status === 429 ? result : { status: 200, models: [model] };
    } },
  });
  t.after(() => worker.stop());
  return Object.assign(s, { worker, manual: () => worker.manual(id, model) });
}

test('定时轮询不试探缺模；两个手动请求只读一次目录、发一题、归还一个并发位', async t => {
  const f = setup(t);
  await f.worker.runOnce();
  assert.equal(f.listings, 0);
  assert.equal(f.sends, 0);
  const results = await Promise.all([f.manual(), f.manual()]);
  assert.equal(results.filter(r => r.restored).length, 1);
  assert.deepEqual([f.listings, f.sends, f.releases], [1, 1, 1]);
  assert.equal(f.health.allowed(id, model), true);
});

for (const [name, change] of Object.entries({
  '账号清单替换': s => s.revision = 'v2', '停用': s => s.row.enabled = false,
  '同端口实例重启': s => s.instance = {}, '换端口': s => s.row.port++,
  '身份更换': s => s.owner = 'b'.repeat(64), '租约到期': s => s.clock += 60_000,
  '新增硬拒绝': s => s.health.recordFailure(id, model, failureOf(403)),
  '新限流': s => s.health.recordFailure(id, model, failureOf(429)),
})) test(`缺模复测遇到${name}，目录后不扣预算，回答后不误恢复`, async t => {
  for (const phase of ['catalog', 'reply']) {
    const f = setup(t, { [phase]: s => { change(s); return Response.json(complete()); } });
    assert.equal((await f.manual()).restored, false);
    assert.equal(f.listings, 1);
    assert.equal(f.reservations, phase === 'catalog' ? 0 : 1);
    assert.equal(f.sends, f.reservations);
    f.owner = owner;
    assert.equal(f.health.allowed(id, model), false);
  }
});

test('目录 429 无有效等待头时冷却一分钟；毫秒等待头与秒数取较晚值', async t => {
  for (const [headers, wait] of [[undefined, 60_000], [{ 'retry-after': 'invalid' }, 60_000],
    [{ 'retry-after': '10', 'retry-after-ms': '120001' }, 120_001]]) {
    const f = setup(t, { catalog: s => s.listings === 1 ? { status: 429, headers } : null });
    assert.equal((await f.manual()).restored, false);
    assert.equal(f.health.snapshot()[0].until, f.clock + wait);
    f.clock += wait - 1;
    assert.equal((await f.manual()).restored, false);
    assert.deepEqual([f.listings, f.sends], [1, 0]);
    f.clock++;
    assert.equal((await f.manual()).restored, true);
  }
});

test('预留被拒、派发前失去租约或目录读取失败均不生成', async t => {
  for (const options of [{ reserve: () => null }, { reserve: s => { s.instance = {}; return () => s.releases++; } },
    { catalog: () => { throw Error('private'); } }]) {
    const s = setup(t, options);
    const result = await s.manual();
    assert.equal(result.restored, false);
    assert.doesNotMatch(result.message, /private/);
    assert.equal(s.sends, 0);
    assert.equal(s.health.snapshot()[0].probing, false);
    assert.equal(s.health.allowed(id, model), false);
  }
});

test('目录列出模型不能代替正确的同模型完整回答，失败后允许管理员重新核实', async t => {
  for (const mutate of [p => p.model = 'other', p => p.output[0].content[0].text = '4',
    p => p.output[0].status = 'incomplete', p => p.output[0].content = { ...p.output[0].content, length: 1 },
    p => p.output.unshift({ type: 'reasoning', status: 'failed' }), p => p.incomplete_details = { reason: 'limit' },
    p => p.response = { error: { type: 'failed' } }]) {
    const malformed = complete(); mutate(malformed);
    const f = setup(t, { reply: s => Response.json(s.sends === 1 ? malformed : complete()) });
    assert.equal((await f.manual()).restored, false);
    assert.equal(f.health.allowed(id, model), false);
    assert.equal((await f.manual()).restored, true);
    assert.equal(f.sends, 2);
  }
});

test('复测收到明确权限拒绝或限流后不再派发缺模测试', async t => {
  for (const status of [403, 429]) {
    const f = setup(t, { reply: () => Response.json({ error: { code: 'model_not_found' } }, { status }) });
    assert.equal((await f.manual()).restored, false);
    f.clock += 600_000;
    assert.equal((await f.manual()).restored, false);
    assert.equal(f.sends, 1);
    assert.equal(f.health.allowed(id, model), false);
  }
});

function previousHold(t) {
  const prefix = join(realpathSync(tmpdir()), 'uma-retest-');
  const root = mkdtempSync(prefix);
  t.after(() => {
    assert.equal(realpathSync(root), root);
    assert.ok(root.startsWith(prefix) && root.length === prefix.length + 6);
    rmSync(root, { recursive: true });
  });
  const expected = { id, model, since, version: randomUUID() };
  const old = { ...expected, owner, reason: 'model', until: null, leaseUntil: 0, count: 1,
    credential: null, alternate: null, outcome: null };
  const store = healthStore(root);
  store.change(() => [old, { ...old, model: 'unrelated', version: randomUUID() }]);
  const path = join(root, 'history.sqlite');
  writeFileSync(path, '', { mode: 0o600 });
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE requests (account, model, owner, at, durationMs, success, retried, errorType);
    CREATE TABLE quota_gaps (start, end); CREATE TABLE quota_identity_gaps (account, owner, start, end);`);
  db.prepare('INSERT INTO requests VALUES(?,?,?,?,?,?,?,?)').run(id, model, owner, since-167, 182, 0, 0, 'model_not_found');
  return { root, expected, path, db, store, identity: () => owner };
}

test('旧缺模经离线确认只获得人工复测资格，预查、重复确认均不改写原账本', async t => {
  const { qualifyLegacy } = await import('../ops/legacy-model.mjs');
  const f = previousHold(t);
  f.db.close();
  const file = join(f.root, 'routing-health', 'faults.json');
  const before = readFileSync(file), [, other] = f.store.read();
  assert.equal(qualifyLegacy(f), true);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(qualifyLegacy({ ...f, apply: true }), true);
  const health = createHealth({ root: f.root, identity: f.identity, credential: () => null });
  assert.equal(health.allowed(id, model), false);
  assert.equal(health.snapshot()[0].recoverable, true);
  assert.equal(health.beginProbe(id, model), null);
  assert.deepEqual(f.store.read()[1], other);
  const after = readFileSync(file);
  assert.equal(qualifyLegacy({ ...f, apply: true }), false);
  assert.deepEqual(readFileSync(file), after);
});

test('未归并的丢失记录或写锁内身份变化拒绝转换，不留下死锁', async t => {
  const { qualifyLegacy } = await import('../ops/legacy-model.mjs');
  const f = previousHold(t);
  f.db.close();
  const file = join(f.root, 'history-gaps.sqlite');
  writeFileSync(file, '', { mode: 0o600 });
  const journal = new DatabaseSync(file);
  try {
    journal.exec('CREATE TABLE gaps (account, owner, start, end)');
    journal.prepare('INSERT INTO gaps VALUES(?,?,?,?)').run(id, owner, since, since);
    assert.equal(qualifyLegacy({ ...f, apply: true }), false);
    journal.exec("UPDATE gaps SET account='other'");
    assert.equal(qualifyLegacy(f), true);
  } finally { journal.close(); }
  let reads = 0;
  const identity = () => { if (++reads > 2) throw Error('unavailable'); return owner; };
  assert.equal(qualifyLegacy({ ...f, identity, apply: true }), false);
  assert.equal(reads, 3);
  assert.equal(f.store.read()[0].detail, undefined);
});

test('旧记录身份、失败时窗、唯一性、权限或版本无法核实时拒绝转换', async t => {
  const { qualifyLegacy } = await import('../ops/legacy-model.mjs');
  for (const change of [f => f.identity = () => null, f => f.expected.version = randomUUID(), f => f.expected.since++,
    f => f.db.exec("UPDATE requests SET owner='different'"), f => f.db.exec('UPDATE requests SET durationMs=166'),
    f => f.db.exec('UPDATE requests SET retried=1'), f => f.db.exec('UPDATE requests SET success=1'),
    f => f.db.exec("UPDATE requests SET errorType='http_403'"), f => f.db.exec('INSERT INTO requests SELECT * FROM requests'),
    f => f.db.prepare('INSERT INTO quota_gaps VALUES(?,?)').run(since, since),
    f => f.db.prepare('INSERT INTO quota_identity_gaps VALUES(?,?,?,?)').run(id, owner, since, since),
    f => chmodSync(f.path, 0o644), f => f.store.change(rows => { rows[0].count++; return rows; }),
    f => f.store.change(rows => { rows[0].detail = 'model_denied'; return rows; })]) {
    const f = previousHold(t);
    change(f); f.db.close();
    const before = f.store.read();
    assert.equal(qualifyLegacy({ ...f, apply: true }), false, String(change));
    assert.deepEqual(f.store.read(), before);
  }
});
