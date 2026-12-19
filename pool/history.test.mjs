import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createHistory } from './history.mjs';

const exec = promisify(execFile);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'uma-history-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'private');
  const history = createHistory(root);
  t.after(() => history.close());
  return { dir, root, history };
}
const base = () => ({ at: Date.now(), platform: 'OpenAI', success: true, account: 'a1', model: 'm1', protocol: 'responses' });

test('无数据是零请求、无测量值，不伪造平台', async t => {
  const { history, root } = fixture(t);
  const { summary, options, trend, recent } = await history.query();
  assert.equal(summary.requests, 0);
  for (const key of ['successRate', 'cacheHitRate', 'tps', 'totalTokens', 'avgDurationMs']) assert.equal(summary[key], null);
  assert.deepEqual([options.platforms, trend, recent], [[], [], []]);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  for (const suffix of ['', '-wal', '-shm']) assert.equal(statSync(join(root, `history.sqlite${suffix}`)).mode & 0o777, 0o600);
});

test('只聚合同一批有效样本：加权流速、缓存分母、覆盖率、缺失与真零', async t => {
  const { history } = fixture(t);
  const row = base();
  for (const fields of [
    { inputTokens: 10, outputTokens: 600, outputMs: 10000, cachedTokens: 0, ttftMs: 0, durationMs: 11000 },
    { inputTokens: 10, outputTokens: 40, outputMs: 1000, cachedTokens: 2, reasoningTokens: 0 },
    { inputTokens: 1000, outputMs: 100 },
    { outputTokens: 90, success: false, outputMs: 1, retried: true, errorType: 'http_429' },
    { outputTokens: 0, outputMs: 0, inputTokens: 0 },
  ]) assert.equal(history.record({ ...row, ...fields }), true);
  const { summary: s, recent, modelTrend, models } = await history.query();
  assert.deepEqual(s.coverage, { usage: 3, input: 4, output: 4, cached: 2, reasoning: 1, cacheHit: 2, ttft: 1, duration: 1, tps: 2 });
  assert.equal(s.tps, 640/11);
  assert.equal(s.successRate, 4/5);
  assert.equal(s.cacheHitRate, 2/20);
  assert.equal(s.avgTtftMs, 0);
  assert.equal(s.avgDurationMs, 11000);
  assert.equal(s.reasoningTokens, 0);
  assert.equal(s.totalTokens, 660);
  assert.equal(s.inputTokens, 1020);
  assert.equal(s.outputTokens, 730);
  assert.deepEqual(recent.map(r => r.tps), [null, null, null, 40, 60]);
  assert.equal(recent[1].retried, true);
  assert.equal(models[0].model, 'm1');
  assert.equal(modelTrend[0].tps, s.tps);
});

test('按服务端自然日处理窗口；累计保留维度，最近十条倒序，筛选使用参数绑定', async t => {
  const { history } = fixture(t);
  const { window } = await history.query();
  const row = { ...base(), group: '研发', inputTokens: 3, outputTokens: 0 };
  for (let i = 0; i < 13; i++) history.record({ ...row, at: window.start + i });
  for (const days of [1, 6, 7, 29, 30]) {
    const d = new Date(window.start); d.setDate(d.getDate() - days);
    history.record({ ...row, at: +d });
  }
  history.record({ ...row, group: '其他', model: 'm2', platform: 'Test', at: window.start });
  const filters = { group: '研发', platform: 'OpenAI', model: 'm1', grain: 'day' };
  for (const [range, expected] of [['today', 13], ['yesterday', 1], ['7d', 15], ['30d', 17]]) {
    const q = await history.query({ ...filters, range });
    assert.equal(q.summary.requests, expected);
    assert.equal(q.allTime.totalTokens, 54);
    assert.equal(q.trend.reduce((n, b) => n+b.requests, 0), expected);
    assert.equal(q.models.length, 1);
    assert.deepEqual(q.options.models, ['m1', 'm2']);
    if (range === 'today') assert.deepEqual(q.recent.map(r => r.at - window.start), [12,11,10,9,8,7,6,5,4,3]);
  }
  assert.equal((await history.query({ group: "' OR 1=1 --" })).allTime.requests, 0);
  await assert.rejects(history.query({ range: 'bogus' }), /时间窗口/);
});

test('重复查询隔离调用者修改，且本地和其他连接提交后立即可见', async t => {
  const { history, root } = fixture(t);
  const filters = { group: '研发' };
  const row = { ...base(), ...filters };
  assert.ok(history.record(row));
  const first = await history.query(filters);
  first.summary.requests = 999;
  first.recent.length = 0;
  const repeat = await history.query(filters);
  assert.equal(repeat.summary.requests, 1);
  assert.equal(repeat.recent.length, 1);
  assert.ok(history.record(row));
  assert.equal((await history.query(filters)).summary.requests, 2);

  const writer = createHistory(root);
  t.after(() => writer.close());
  assert.ok(writer.record(row));
  await writer.query();
  assert.equal((await history.query(filters)).summary.requests, 3);
  assert.equal((await history.query({ model: '研发' })).summary.requests, 0);
  assert.equal((await history.query({ ...filters, grain: 'day' })).window.grain, 'day');
});

test('关闭排空后重开；持久化分组名称快照，不存额外字段或正文', async t => {
  const { history, root } = fixture(t);
  mkdirSync(root, { mode: 0o700 });
  const groups = join(root, 'groups.json');
  writeFileSync(groups, JSON.stringify([{ id: '123', name: '组甲', members: ['a1'] }]), { mode: 0o600 });
  history.record({ ...base(), key: 'PRIVATE-MARKER-42', content: 'PRIVATE-MARKER-42' });
  await history.close();
  assert.equal(history.record(base()), false);
  await assert.rejects(history.query());
  writeFileSync(groups, '[]');
  const reopened = createHistory(root);
  try {
    const { recent } = await reopened.query();
    assert.equal(recent[0].group, '组甲');
    assert.equal(recent[0].key, undefined);
    assert.equal(readFileSync(join(root, 'history.sqlite')).includes('PRIVATE-MARKER-42'), false);
  } finally { await reopened.close(); }
});

test('有界队列拒绝过量行；拒绝的行不加入统计', async t => {
  const { history } = fixture(t);
  const row = { ...base(), group: 'G' };
  let accepted = 0;
  for (let i = 0; i < 800; i++) accepted += history.record(row);
  const result = await history.query();
  assert.ok(accepted > 0 && accepted < 800);
  assert.equal(result.summary.requests, accepted);
  assert.equal(result.dropped, 800 - accepted);
});

test('多独立写进程共享首次创建的数据库；已打开的读取端观察新提交', async t => {
  const { root, history } = fixture(t);
  const program = `import {createHistory} from ${JSON.stringify(new URL('./history.mjs', import.meta.url).href)};
    const h = createHistory(process.argv[1]);
    for(let i=0;i<32;i++) h.record({at:Date.now(),success:true,account:process.argv[2],inputTokens:10,outputTokens:0});
    const q = await h.query(); if(q.dropped) throw Error('dropped writes'); await h.close();`;
  const children = Array.from({length: 5}, (_, i) => exec(process.execPath, ['--input-type=module','-e', program, root, `a${i}`]));
  const first = await history.query();
  await Promise.all(children);
  const q = await history.query();
  assert.ok(first.summary.requests <= q.summary.requests);
  assert.equal(q.summary.requests, 160);
  assert.equal(q.summary.totalTokens, 1600);
  assert.deepEqual(q.options.groups, ['未分组']);
});

test('分组文件损坏时只标记分组未知，真实请求与用量仍保留', async t => {
  const { root, history } = fixture(t);
  await history.query();
  writeFileSync(join(root, 'groups.json'), '{', { mode: 0o600 });
  history.record({ ...base(), inputTokens: 3, outputTokens: 1 });
  const q = await history.query();
  assert.equal(q.recent[0].group, null);
  assert.equal(q.summary.totalTokens, 4);
  assert.equal(q.dropped, 0);
});

test('禁用 Node SQLite 时查询给出能力诊断，不创建数据库，不中断调用方', async t => {
  const { root } = fixture(t);
  const program = `import {createHistory} from ${JSON.stringify(new URL('./history.mjs', import.meta.url).href)};
    import assert from 'node:assert/strict';
    const h = createHistory(process.argv[1]); h.record({at:Date.now(),success:true});
    await assert.rejects(h.query(), /node:sqlite/); await h.close();`;
  await exec(process.execPath, ['--input-type=module', '-e', program, root], { env: { ...process.env, NODE_OPTIONS: '--no-experimental-sqlite' } });
  assert.equal(existsSync(root), false);
});

test('持有真实 SQLite 写锁时主线程仍可释放锁，排队写入随后提交', { timeout: 10000 }, async t => {
  const { root, history } = fixture(t);
  await history.query();
  const { DatabaseSync } = await import('node:sqlite');
  const blocker = new DatabaseSync(join(root, 'history.sqlite'));
  blocker.exec('BEGIN IMMEDIATE');
  try {
    assert.equal(history.record(base()), true);
    const after = history.query();
    await new Promise(resolve => setTimeout(resolve, 30));
    blocker.exec('ROLLBACK');
    assert.equal((await after).summary.requests, 1);
  } finally { blocker.close(); }
});

for (const attack of ['public', 'root-link', 'db-link', 'wal-link', 'journal-link', 'db-hardlink']) {
  test(`拒绝非私有目录、链接及旁文件：${attack}`, async t => {
    const { dir, root, history } = fixture(t);
    const external = join(dir, 'outside');
    if (attack === 'root-link') { mkdirSync(external, { mode: 0o700 }); symlinkSync(external, root); }
    else {
      mkdirSync(root, { mode: 0o700 });
      writeFileSync(external, 'keep', { mode: 0o600 });
      if (attack === 'public') chmodSync(root, 0o755);
      else if (attack === 'db-hardlink') linkSync(external, join(root, 'history.sqlite'));
      else symlinkSync(external, join(root, 'history.sqlite' + ({'db-link':'','wal-link':'-wal','journal-link':'-journal'})[attack]));
    }
    assert.equal(history.record(base()), true); // Scheduling succeeds; write error never escapes the request path.
    await assert.rejects(history.query(), /历史数据库不可用/);
    if (attack === 'root-link') assert.equal(existsSync(join(external, 'history.sqlite')), false);
    else assert.equal(readFileSync(external, 'utf8'), 'keep');
  });
}

test('美元估值按模型分别计算，缓存仅计一次，缺失用量不计价', async t => {
  const { history } = fixture(t);
  const { window } = await history.query();
  const row = { ...base(), at: window.start, model: 'gpt-6.2-astra', inputTokens: 100000, cachedTokens: 50000, outputTokens: 2000 };
  history.record(row); // 0.40 + 0.02 + 0.08
  history.record({ ...row, model: 'gpt-6.2-sol' }); // 0.10 + 0.005 + 0.02
  history.record({ ...row, cachedTokens: null });
  history.record({ ...row, model: 'unknown' });
  history.record({ ...row, at: window.start - 1 });
  const q = await history.query();
  assert.equal(q.summary.estimatedUsd, 0.625);
  assert.equal(q.summary.pricedRequests, 2);
  assert.equal(q.allTime.estimatedUsd, 1.125);
  assert.equal(q.models.find(m => m.model === row.model).estimatedUsd, 0.5);
  assert.equal((await history.query({ model: 'unknown' })).summary.estimatedUsd, null);
});

test('旧历史保留，新增任务列不回填，拒绝原始标识和任意原因文本',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {root,history}=fixture(t);
  mkdirSync(root,{mode:0o700});
  const path=join(root,'history.sqlite');
  writeFileSync(path,'',{mode:0o600});
  const db=new DatabaseSync(path);
  db.exec('CREATE TABLE requests(at INTEGER,platform TEXT,account TEXT,"group" TEXT,model TEXT,protocol TEXT,success INTEGER,errorType TEXT,retried INTEGER,inputTokens INTEGER,outputTokens INTEGER,cachedTokens INTEGER,reasoningTokens INTEGER,ttftMs REAL,outputMs REAL,durationMs REAL)');
  db.prepare('INSERT INTO requests(at,success,retried,account) VALUES (?,1,0,?)').run(Date.now()-10,'legacy');
  db.close();
  history.record({...base(),task:'123456abcdef',routeReason:'stay',inputTokens:100,cachedTokens:0});
  history.record({...base(),task:'raw-session-id',routeReason:'private message'});
  const {recent}=await history.query();
  assert.equal(recent.length,3);
  assert.equal(recent[2].account,'legacy');
  assert.equal(recent[2].task,null);
  assert.equal(recent[2].routeReason,null);
  assert.equal(recent[1].task,'123456abcdef');
  assert.equal(recent[1].routeReason,'stay');
  assert.equal(recent[1].cachedTokens,0);
  assert.equal(recent[0].task,null);
  assert.equal(recent[0].routeReason,null);
});

test('历史保留续接拒绝的具体原因，不收录未识别的诊断文本', async t => {
  const { history } = fixture(t);
  const reasons = ['reply/owner_legacy','tool/owner_missing','owner_ambiguous','owner_changed','owner_unavailable','missing_parent','private-text'];
  for (const [index, routeReason] of reasons.entries()) history.record({ ...base(), at: Date.now() + index, success: false, routeReason });
  const { recent } = await history.query();
  assert.deepEqual(recent.map(row => row.routeReason).reverse(), [...reasons.slice(0,-1), null]);
});

test('未知结果保留请求和实测用量，不计成功、失败或成功率分母', async t => {
  const { history } = fixture(t);
  const unknown = { ...base(), success: null, errorType: 'completion_unknown', outputTokens: 7 };
  assert.equal(history.record(unknown), true);
  const first = await history.query();
  assert.equal(first.summary.successRate, null);
  assert.equal(first.summary.outputTokens, 7);
  assert.equal(first.recent[0].success, null);
  assert.equal(history.record(base()), true);
  assert.equal(history.record({ ...base(), success: false, errorType: 'http_500' }), true);
  const data = await history.query();
  for (const row of [data.summary, data.platforms[0], data.models[0]]) {
    assert.deepEqual([row.requests, row.successes, row.failures, row.unknown, row.successRate], [3,1,1,1,0.5]);
  }
  assert.equal(data.trend.reduce((sum, r) => sum + r.unknown, 0), 1);
});
