// Local, disposable database. Run with: node ops/bench-history.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHistory } from '../pool/history.mjs';

const root = mkdtempSync(join(tmpdir(), 'uma-bench-'));
const history = createHistory(root);
const rows = 20_000;
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
try {
  const { window } = await history.query();
  const db = new DatabaseSync(join(root, 'history.sqlite'));
  try {
    db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < ?)
      INSERT INTO requests(at,platform,model,success,retried,inputTokens,cachedTokens,outputTokens)
      SELECT ? + n, 'OpenAI', 'gpt-5', 1, 0, 800, 100, 80 FROM seq`).run(rows, window.start);
  } finally { db.close(); }
  const repeated = [], changed = [];
  for (let i = 0; i <= 9; i++) {
    if (i) assert.ok(history.record({ at: window.start, success: true, group: 'bench' }));
    const start = performance.now();
    const result = await history.query();
    const middle = performance.now();
    const repeat = await history.query();
    const end = performance.now();
    assert.equal(result.summary.requests, rows + i);
    assert.deepEqual(repeat, result);
    if (i) { changed.push(middle - start); repeated.push(end - middle); }
  }
  console.log({ node: process.version, rows, rounds: repeated.length,
    afterWriteMedianMs: median(changed), repeatMedianMs: median(repeated) });
} finally {
  await history.close();
  rmSync(root, { recursive: true, force: true });
}
