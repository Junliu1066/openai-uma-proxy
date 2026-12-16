// Offline, one fault at a time. The default check never writes to the health
// ledger. Even --apply only enables the existing manual test; it cannot unpause.
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { routingIdentity, validId } from '../pool/accounts.mjs';
import { healthStore } from '../pool/health-store.mjs';
import { validateHealthRows } from '../pool/health.mjs';
import { modelId } from '../pool/observe.mjs';
import { privateFile } from '../pool/private-db.mjs';

function inspect(file, query) {
  privateFile(lstatSync(file));
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat) privateFile(stat);
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    return query(db);
  } finally { db.close(); }
}

function confirmedMissing(root, { id, model, since }, owner) {
  const gaps = join(root, 'history-gaps.sqlite');
  const scope = [id, owner, since, since];
  const overlap = `account IN ('',?) AND owner IN ('',?) AND start<=? AND end>=?`;
  if (lstatSync(gaps, { throwIfNoEntry: false }) &&
      inspect(gaps, db => db.prepare(`SELECT 1 FROM gaps WHERE ${overlap} LIMIT 1`).get(...scope))) return false;
  return inspect(join(root, 'history.sqlite'), db => {
    // since is the time of failure; at is the start. Count all overlapping
    // attempts before checking the result or identity, not just the desired one.
    const rows = db.prepare(`SELECT owner, success, retried, errorType, durationMs FROM requests
      WHERE account=? AND model=? AND at<=? AND (durationMs IS NULL OR at+durationMs>=?) LIMIT 2`)
      .all(id, model, since, since);
    const [r] = rows;
    if (rows.length !== 1 || !Number.isFinite(r.durationMs) || r.owner !== owner || r.success !== 0 ||
        r.retried !== 0 || r.errorType !== 'model_not_found') return false;
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    if (table.get('quota_gaps') && db.prepare('SELECT 1 FROM quota_gaps WHERE start<=? AND end>=? LIMIT 1').get(since, since)) return false;
    return !table.get('quota_identity_gaps') || !db.prepare(`SELECT 1 FROM quota_identity_gaps WHERE ${overlap} LIMIT 1`).get(...scope);
  });
}

export function qualifyLegacy({ root, expected, identity = id => routingIdentity(root, id), apply = false }) {
  try {
    const { id, model, since, version } = expected;
    if (!validId(id) || !modelId(model) || !Number.isSafeInteger(since) || since < 0 || since + 60_000 > Date.now()) return false;
    const store = healthStore(root), rows = store.read({ create: false });
    const owner = identity(id);
    if (!owner) return false;
    function target(rows) {
      const matches = validateHealthRows(rows).filter(f => f.id === id && (!f.model || f.model === model));
      const [f] = matches;
      return matches.length === 1 && f.model === model && f.reason === 'model' && f.detail === undefined &&
        f.owner === owner && f.since === since && f.version === version && f.count === 1 && f.until === null &&
        f.leaseUntil === 0 && f.alternate === null && f.outcome === null && f.credential === null && !f.shared && !f.autoSent ? f : null;
    }
    if (!target(rows) || !confirmedMissing(root, expected, owner) || identity(id) !== owner) return false;
    if (apply !== true) return true;
    let converted = false;
    store.change(current => {
      // A changed precondition is not a failed disk write. Return the rows
      // unmodified so the health store doesn't strand its fail-closed lock.
      try {
        const f = target(current);
        if (f && identity(id) === owner) {
          Object.assign(f, { detail: 'model_not_found', until: since + 60_000, version: randomUUID() });
          converted = true;
        }
      } catch { return current; }
      return current;
    });
    return converted;
  } catch { return false; }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [id, model, timestamp, flag, extra] = process.argv.slice(2);
  const root = fileURLToPath(new URL('../.pool-state', import.meta.url));
  const apply = flag === '--apply';
  if (!validId(id) || !modelId(model) || !/^\d+$/.test(timestamp) || (flag !== undefined && !apply) || extra !== undefined) {
    console.error('用法：node ops/legacy-model.mjs 账号别名 模型 首次异常毫秒时间戳 [--apply]');
    process.exitCode = 2;
  } else {
    let eligible = false;
    try {
      const expected = healthStore(root).read({ create: false }).find(f => f.id === id && f.model === model && f.since === Number(timestamp));
      eligible = qualifyLegacy({ root, expected, apply });
    } catch { /* Refuse to report or modify unverifiable state. */ }
    if (eligible) console.log(apply ? '已允许手动复测，模型仍暂停。' : '符合手动复测条件，未更改记录。');
    else { console.error('无法唯一确认旧缺模记录，未授予复测资格。'); process.exitCode = 1; }
  }
}
