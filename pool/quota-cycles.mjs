// Keep raw quota percentages independent of the rounded/clamped admin display.
export const rawQuotaPercent = Symbol('rawQuotaPercent');
export function measuredPercent(window) {
  if (!window) return null;
  const value = Object.hasOwn(window, rawQuotaPercent) ? window[rawQuotaPercent] : window.usedPercent;
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}
export function quotaRows(account, owner, usage, start, at) {
  if (!/^[a-f0-9]{64}$/.test(owner ?? '') || !Number.isSafeInteger(start) || !Number.isSafeInteger(at) || at < start ||
      typeof usage?.planType !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(usage.planType)) return [];
  return ['primary', 'secondary'].flatMap(kind => {
    const w = usage[kind];
    if (!w) return [];
    const percent = measuredPercent(w);
    const reset = Date.parse(w.resetAt), seconds = w.windowSeconds;
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isFinite(reset) || reset <= at ||
        reset - seconds * 1000 > start || percent === null) return [];
    return [{ account, owner, plan: usage.planType, kind, seconds, reset, start, at, percent }];
  });
}

// Coalesce only losses of the same identity. Empty scope components mean genuinely unknown.
export function markQuotaGap(gaps, row) {
  const account = typeof row?.account === 'string' && /^[a-z0-9-]{1,64}$/.test(row.account) ? row.account : '';
  const owner = typeof row?.owner === 'string' && /^[a-f0-9]{64}$/.test(row.owner) ? row.owner : '';
  const start = Number.isSafeInteger(row?.at) ? row.at : Date.now();
  const end = start + (Number.isFinite(row?.durationMs) ? Math.max(0, Math.ceil(row.durationMs)) : Math.max(0, Date.now() - start));
  const key = account + ':' + owner, prior = gaps.get(key);
  gaps.set(key, [account, owner, Math.min(start, prior?.[2] ?? start), Math.max(end, prior?.[3] ?? end)]);
}

export function initializeQuota(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS quota_samples(account TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL,
    at INTEGER NOT NULL, start INTEGER NOT NULL, plan TEXT NOT NULL, seconds INTEGER NOT NULL, reset INTEGER NOT NULL,
    percent REAL NOT NULL, PRIMARY KEY(account,owner,kind,at)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS quota_gaps(start INTEGER NOT NULL,end INTEGER NOT NULL,PRIMARY KEY(start,end)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS quota_identity_gaps(account TEXT NOT NULL,owner TEXT NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,
      PRIMARY KEY(account,owner,start,end)) WITHOUT ROWID`);
}
export function insertQuota(db, rows) {
  const insert = db.prepare('INSERT OR IGNORE INTO quota_samples(account,owner,kind,at,start,plan,seconds,reset,percent) VALUES(?,?,?,?,?,?,?,?,?)');
  const existing = db.prepare('SELECT start,plan,seconds,reset,percent FROM quota_samples WHERE account=? AND owner=? AND kind=? AND at=?');
  const conflict = db.prepare('INSERT OR IGNORE INTO quota_identity_gaps(account,owner,start,end) VALUES(?,?,?,?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of rows) {
      if (insert.run(r.account,r.owner,r.kind,r.at,r.start,r.plan,r.seconds,r.reset,r.percent).changes) continue;
      const prior = existing.get(r.account,r.owner,r.kind,r.at);
      if (!prior || Object.keys(prior).some(k => prior[k] !== r[k])) {
        // Conflicting samples are not idempotent duplicates. A gap also prevents
        // attributing the interval when a later sample becomes the endpoint.
        conflict.run(r.account,r.owner,Math.min(prior?.start ?? r.start, r.start),r.at);
      }
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function readQuotaCycles(db, { account, owner }) {
  // A sample covers a request/response time interval. Count only complete generations strictly
  // between the two reads. A boundary overlap, legacy owner or incomplete usage invalidates the estimate.
  const requests = db.prepare(`SELECT COUNT(*) n, SUM(CASE WHEN owner IS ? AND success=1 AND retried=0
    AND durationMs IS NOT NULL AND at>? AND at+durationMs<? AND inputTokens IS NOT NULL AND outputTokens IS NOT NULL
    THEN 1 ELSE 0 END) covered, TOTAL(inputTokens+outputTokens) tokens FROM requests
    WHERE account=? AND (owner IS ? OR owner IS NULL) AND at<=? AND (at+durationMs>=? OR (durationMs IS NULL AND at>=?))`);
  const samples = db.prepare(`SELECT kind,seconds,reset,start,at,plan,percent FROM quota_samples
    WHERE account=? AND owner=? AND kind=? ORDER BY at DESC`);
  // Previously persisted unscoped gaps cannot be attributed after the fact.
  const gap = db.prepare(`SELECT 1 FROM quota_identity_gaps WHERE account IN ('',?) AND owner IN ('',?) AND start<=? AND end>=?
    UNION ALL SELECT 1 FROM quota_gaps WHERE start<=? AND end>=? LIMIT 1`);
  const cycles = [];
  for (const kind of ['primary','secondary']) {
    const groups = [];
    for (const s of samples.iterate(account,owner,kind)) {
      let g = groups.at(-1);
      if (!g || g.plan !== s.plan || g.seconds !== s.seconds || g.reset !== s.reset) {
        if (groups.length === 25) break;
        g = { ...s, latest: s, first: s, samples: 0, valid: true };
        groups.push(g);
      } else if (s.percent > g.first.percent || s.at >= g.first.start) g.valid = false;
      g.first = s; g.samples++;
    }
    let previous;
    for (const g of groups.reverse()) {
      let observedTokens = null, tokensPerPoint = null, changePercent = null;
      const delta = g.latest.percent - g.first.percent;
      if (g.valid && delta > 0 && !gap.get(account, owner, g.latest.at, g.first.start, g.latest.at, g.first.start)) {
        const r = requests.get(owner,g.first.at,g.latest.start,account,owner,g.latest.at,g.first.start,g.reset-g.seconds*1000);
        if (r.n > 0 && r.covered === r.n && Number.isSafeInteger(r.tokens) && r.tokens > 0) {
          observedTokens = r.tokens; tokensPerPoint = r.tokens / delta;
        }
      }
      if (tokensPerPoint && previous?.tokensPerPoint && previous.plan === g.plan && previous.seconds === g.seconds &&
          previous.reset === g.reset-g.seconds*1000) changePercent = 100 * (tokensPerPoint / previous.tokensPerPoint - 1);
      previous = {plan:g.plan, seconds:g.seconds, reset:g.reset, tokensPerPoint};
      cycles.push({ kind, windowSeconds:g.seconds, resetAt:new Date(g.reset).toISOString(), firstUsedPercent:g.first.percent,
        lastUsedPercent:g.latest.percent, observedTokens, tokensPerPoint, changePercent, samples:g.samples });
    }
  }
  return {cycles:cycles.sort((a,b) => b.resetAt.localeCompare(a.resetAt) || a.kind.localeCompare(b.kind))};
}
