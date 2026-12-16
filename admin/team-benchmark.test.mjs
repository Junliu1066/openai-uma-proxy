import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { teamBenchmarkStore } from '../pool/health-store.mjs';
import { benchmarkDelay, createTeamBenchmark } from './team-benchmark.mjs';
import { teamQuestions } from './team-questions.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'uma-benchmark-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let now = 100, scheduled;
  const sent = [];
  const rows = ['a', 'b'].map(id => ({ id, owner: id, subject: id.repeat(64) }));
  const base = { root, candidates: () => rows, now: () => now, interval: () => 20 * 60_000,
    schedule(run, delay) { scheduled = { run, delay }; }, clear() {}, onError: () => assert.fail('benchmark error'),
    prepare: row => ({ close() {}, async send(text) { sent.push([row.id, text]); return { text: '7' }; } }),
  };
  return { root, rows, sent, create: options => createTeamBenchmark({ ...base, ...options }),
    async tick() { const { run, delay } = scheduled; now += delay; await run(); } };
}

test('bank has 200 distinct prompts and delay stays between 20 and 60 minutes', () => {
  assert.equal(new Set(teamQuestions.map(q => q.text)).size, 200);
  assert.ok(teamQuestions.every(q => Number.isSafeInteger(q.expected)));
  for (let i = 0; i < 100; i++) assert.ok([benchmarkDelay()].every(n => n >= 1200000 && n <= 3600000));
});

test('rotation persists across restart; an exhausted account does not repeat', async t => {
  const f = fixture(t);
  const store = teamBenchmarkStore(f.root);
  store.change(() => [{ nextAt: 0, cursor: '' }, { subject: f.rows[0].subject, sent: 199, last: 'ungraded' }]);
  const first = f.create();
  await f.tick();
  await first.close();
  const reopened = f.create();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.sent, [['a', teamQuestions[199].text], ['b', teamQuestions[0].text], ['b', teamQuestions[1].text]]);
  await reopened.close();
});

test('losing the tag during preflight or closing while preparing sends no question', async t => {
  const f = fixture(t);
  f.rows.splice(1);
  let closed = 0;
  let runner;
  const plan = { close() { closed++; }, send() { assert.fail('should not send'); } };
  runner = f.create({ async prepare() { f.rows.splice(0); return plan; } });
  await f.tick();
  await runner.close();
  assert.equal(closed, 1);
  f.rows.push({ id: 'a', owner: 'a', subject: 'a'.repeat(64) });
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  runner = f.create({ async prepare(_row, signal) {
    entered();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return plan;
  } });
  const tick = f.tick();
  await started;
  await runner.close();
  await tick;
  assert.equal(closed, 2);
  assert.deepEqual(teamBenchmarkStore(f.root).read(), []);
});

test('unavailable preflight does not consume a question; unknown POST result does', async t => {
  const f = fixture(t);
  f.rows.splice(1);
  let attempts = 0;
  const runner = f.create({ prepare() {
    if (++attempts === 1) return;
    return { close() {}, async send(text) { f.sent.push(text); return { error: 'timeout' }; } };
  } });
  await f.tick();
  await f.tick();
  await f.tick();
  await runner.close();
  assert.deepEqual(f.sent, teamQuestions.slice(0, 2).map(q => q.text));
  assert.equal(teamBenchmarkStore(f.root).read()[1].last, 'ungraded');
});
