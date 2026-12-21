import { parentPort, workerData } from 'node:worker_threads';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { privateFile, securePaths } from './private-db.mjs';
import { gapJournal } from './history-gaps.mjs';
import { initializeQuota, insertQuota, markQuotaGap, readQuotaCycles } from './quota-cycles.mjs';
import { readGroups } from './groups-catalog.mjs';

const { standardShortUsdPerMillion: rates } = JSON.parse(readFileSync(new URL('./token-rates.json', import.meta.url), 'utf8'));
function estimateUsd(platform, model, input, cached, output) {
  if (platform !== 'OpenAI' || !Object.hasOwn(rates, model) ||
      ![input, cached, output].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) return null;
  const rate = rates[model];
  return ((input - cached) * rate.input + cached * rate.cached + output * rate.output) / 1e6;
}
const estimate = 'estimateUsd(platform, model, inputTokens, cachedTokens, outputTokens)';
const costColumns = `, SUM(${estimate}) AS estimatedUsd, COUNT(${estimate}) AS pricedRequests`;

const root = resolve(workerData.root);
const file = join(root, 'history.sqlite');
const fields = ['at', 'platform', 'account', 'group', 'model', 'protocol', 'success', 'errorType', 'retried', 'inputTokens', 'outputTokens', 'cachedTokens', 'reasoningTokens', 'ttftMs', 'outputMs', 'durationMs', 'task', 'routeReason'];
const columns = fields.map(key => `"${key}"`).join(',');
const unavailable = '历史数据库不可用，请检查私有状态目录权限及可用空间。';
const support = '当前 Node.js 不支持 node:sqlite；请使用支持 SQLite 的 Node.js。';
const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));
const supported = typeof DatabaseSync === 'function' && typeof DatabaseSync.prototype.function === 'function';
let db, insert;

function open() {
  if (db) return;
  securePaths(root, file);
  const handle = new DatabaseSync(file);
  try {
    handle.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA trusted_schema=OFF;
      CREATE TABLE IF NOT EXISTS requests (at INTEGER NOT NULL, platform TEXT, account TEXT, "group" TEXT,
        model TEXT, protocol TEXT, success INTEGER NOT NULL, errorType TEXT, retried INTEGER NOT NULL,
        inputTokens INTEGER, outputTokens INTEGER, cachedTokens INTEGER, reasoningTokens INTEGER,
        ttftMs REAL, outputMs REAL, durationMs REAL, task TEXT, routeReason TEXT);
      CREATE INDEX IF NOT EXISTS requests_at ON requests(at);`);
    const missing = () => {
      const existing = new Set(handle.prepare('PRAGMA table_info(requests)').all().map(c => c.name));
      return ['task','routeReason','owner'].filter(name => !existing.has(name));
    };
    if (missing().length) {
      // The resident and console may open an older history file together.
      handle.exec('BEGIN IMMEDIATE');
      for (const name of missing()) handle.exec('ALTER TABLE requests ADD COLUMN ' + name + ' TEXT');
      handle.exec('COMMIT');
    }
    insert = handle.prepare(`INSERT INTO requests (${columns}, owner) VALUES (${fields.map(() => '?').join(',')}, ?)`);
    db = handle;
  } catch (e) { handle.close(); throw e; }
}
function record(row) {
  if (row.group === null) {
    try {
      const stat = lstatSync(join(root, 'groups.json'), { throwIfNoEntry: false });
      if (stat) privateFile(stat,join(root,'groups.json'));
      const match = readGroups(root).find(g => g.members.includes(row.account));
      row.group = !match ? '未分组' : typeof match.name === 'string' && match.name.length <= 60 ? match.name : null;
    } catch {
      // A broken or unsafe optional catalog must not discard measured usage.
      row.group = null;
    }
  }
  insert.run(...fields.map(key => row[key]), row.owner);
}
function timeWindow({ range = 'today', grain = 'hour' }) {
  const days = { today: 1, yesterday: 1, '7d': 7, '30d': 30 };
  if (!Object.hasOwn(days, range) || !['hour', 'day'].includes(grain)) throw new Error('无效的统计时间窗口。');
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  if (range !== 'yesterday') end.setDate(end.getDate() + 1);
  const start = new Date(end);
  start.setDate(start.getDate() - days[range]);
  return { start: +start, end: +end, range, grain, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}
const speed = 'success=1 AND outputTokens IS NOT NULL AND outputMs>0';
// Validate historical rows on read as well as new writes. Keep independent
// counters when possible, but only paired samples contribute to the ratio.
const cache = 'inputTokens > 0 AND cachedTokens BETWEEN 0 AND inputTokens';
const cached = 'CASE WHEN cachedTokens>=0 AND (inputTokens IS NULL OR cachedTokens<=inputTokens) THEN cachedTokens END';
const reasoning = 'CASE WHEN reasoningTokens>=0 AND (outputTokens IS NULL OR reasoningTokens<=outputTokens) THEN reasoningTokens END';
const displayColumns = fields.map(key => key === 'cachedTokens' ? `${cached} AS cachedTokens` :
  key === 'reasoningTokens' ? `${reasoning} AS reasoningTokens` : `"${key}"`).join(',');
const countFields = { usage: 'inputTokens + outputTokens', input: 'inputTokens', output: 'outputTokens', cached, reasoning, cacheHit: `CASE WHEN ${cache} THEN 1 END`, tps: `CASE WHEN ${speed} THEN 1 END`, ttft: 'ttftMs', duration: 'durationMs' };
const aggregate = `COUNT(*) requests, COUNT(*) FILTER (WHERE success=1) successes,
  COUNT(*) FILTER (WHERE success=0 AND errorType IS NOT 'completion_unknown') failures,
  COUNT(*) FILTER (WHERE errorType='completion_unknown') unknown,
  AVG(success) FILTER (WHERE errorType IS NOT 'completion_unknown') successRate,
  SUM(inputTokens) inputTokens, SUM(outputTokens) outputTokens, SUM(inputTokens+outputTokens) totalTokens,
  SUM(${cached}) cachedTokens, SUM(${reasoning}) reasoningTokens,
  1.0 * SUM(cachedTokens) FILTER (WHERE ${cache}) / SUM(inputTokens) FILTER (WHERE ${cache}) cacheHitRate,
  1000.0 * SUM(outputTokens) FILTER (WHERE ${speed}) / SUM(outputMs) FILTER (WHERE ${speed}) tps,
  AVG(ttftMs) avgTtftMs, AVG(durationMs) avgDurationMs,
  ${Object.entries(countFields).map(([key, expr]) => `COUNT(${expr}) cov_${key}`).join(',')}`;
function metrics(row) {
  row.coverage = {};
  for (const key of Object.keys(countFields)) {
    row.coverage[key] = row[`cov_${key}`];
    delete row[`cov_${key}`];
  }
  return row;
}
// The worker serializes requests; postMessage clones the snapshot for each caller.
// data_version changes on other connections' commits, total_changes on our own writes.
let lastQuery;
function query(filters) {
  const window = timeWindow(filters);
  const { data_version } = db.prepare('PRAGMA data_version').get();
  const { writes } = db.prepare('SELECT total_changes() AS writes').get();
  const key = JSON.stringify([window, filters, data_version, writes]);
  if (lastQuery?.key === key) return lastQuery.result;

  lastQuery = undefined;
  const result = aggregateHistory(filters, window);
  // Avoid retaining unusually high-cardinality reports between requests.
  const rows = result.modelTrend.length + result.models.length + result.platforms.length +
    result.options.models.length + result.options.groups.length + result.options.platforms.length;
  if (rows <= 4096 && db.prepare('PRAGMA data_version').get().data_version === data_version) {
    lastQuery = { key, result };
  }
  return result;
}

function aggregateHistory(filters, window) {
  const keys = ['platform', 'group', 'model'].filter(key => filters[key] != null);
  const where = ['1', ...keys.map(key => `"${key}"=?`)].join(' AND ');
  const args = keys.map(key => filters[key]);
  const period = `FROM requests WHERE ${where} AND at >= ? AND at < ?`;
  const bounds = [...args, window.start, window.end];
  // Bucket each instant using local civil time, retaining distinct repeated hours at DST fallback.
  const bucket = window.grain === 'day' ? 'dayBucket(at)' : 'hourBucket(at)';
  const grouped = (dimensions, order, extra = '') => db.prepare(`SELECT ${dimensions}, ${aggregate}${extra} ${period} GROUP BY ${dimensions.split(',').map((_, i) => i + 1)} ORDER BY ${order}`).all(...bounds).map(metrics);
  const values = key => db.prepare(`SELECT DISTINCT "${key}" v FROM requests WHERE "${key}" IS NOT NULL ORDER BY v`).all().map(row => row.v);
  db.exec('BEGIN');
  try {
    const result = {
      window, options: { platforms: values('platform'), groups: values('group'), models: values('model') },
      summary: metrics(db.prepare(`SELECT ${aggregate}${costColumns} ${period}`).get(...bounds)),
      allTime: metrics(db.prepare(`SELECT ${aggregate}${costColumns} FROM requests WHERE ${where}`).get(...args)),
      platforms: grouped('platform', 'requests DESC,platform'), models: grouped('model', 'requests DESC,model', costColumns),
      trend: grouped(`${bucket} AS at`, '1'), modelTrend: grouped(`${bucket} AS at,model`, '1,2'),
      recent: db.prepare(`SELECT ${displayColumns}, CASE WHEN ${speed} THEN 1000.0 * outputTokens / outputMs END tps ${period} ORDER BY at DESC,rowid DESC LIMIT 10`).all(...bounds).map(row => ({ ...row, success: row.errorType === 'completion_unknown' ? null : !!row.success, retried: !!row.retried })),
    };
    db.exec('COMMIT');
    return result;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
let hasBuckets = false;
const journal = gapJournal(root, DatabaseSync);
const pendingGaps = new Map();
function persistGap() {
  if (!pendingGaps.size) return;
  initializeQuota(db);
  const insert = db.prepare('INSERT OR IGNORE INTO quota_identity_gaps(account,owner,start,end) VALUES(?,?,?,?)');
  for (const [key, gap] of pendingGaps) {
    insert.run(...gap);
    pendingGaps.delete(key);
  }
}
parentPort.on('message', ({ id, kind, row, filters }) => {
  if (kind === 'gap') {
    for (const [account,owner,at,end] of row) markQuotaGap(pendingGaps, { account, owner, at, durationMs: end-at });
  }
  if (kind === 'close') {
    try {
      if (db) {
        try { persistGap(); } catch { /* Fall back to the separate gap journal below. */ }
        finally { db.close(); }
      }
      if (supported && pendingGaps.size) {
        try { journal.save(pendingGaps); }
        catch { parentPort.postMessage({id, result:{incomplete:true}}); return; }
      }
      parentPort.postMessage({ id });
    }
    catch { parentPort.postMessage({ id, error: unavailable }); }
    finally { parentPort.close(); }
    return;
  }
  try {
    if (!supported) throw new Error(support);
    open();
    persistGap();
    if (kind === 'gap') { parentPort.postMessage({id}); return; }
    if (kind === 'quota-read') journal.recover(db);
    if (kind === 'record') { record(row); parentPort.postMessage({ id }); return; }
    if (kind === 'quota-write' || kind === 'quota-read') {
      initializeQuota(db);
      const result = kind === 'quota-write' ? insertQuota(db,row) : readQuotaCycles(db,filters);
      parentPort.postMessage({ id, result });
      return;
    }
    if (!hasBuckets) {
      db.function('estimateUsd', { deterministic: true }, estimateUsd);
      db.function('dayBucket', ms => new Date(ms).setHours(0, 0, 0, 0));
      db.function('hourBucket', ms => { const d = new Date(ms); return ms - (d.getMinutes()*60 + d.getSeconds())*1000 - d.getMilliseconds(); });
      hasBuckets = true;
    }
    parentPort.postMessage({ id, result: query(filters) });
  } catch (error) {
    if (kind === 'record') markQuotaGap(pendingGaps, row);
    if (kind === 'quota-write') {
      for (const sample of row) markQuotaGap(pendingGaps, {account:sample.account, owner:sample.owner, at:sample.start, durationMs:sample.at-sample.start});
    }
    if (supported && pendingGaps.size) {
      try { journal.save(pendingGaps); } catch { /* Keep pending until the next write or close. */ }
    }
    // Do not surface paths, malformed JSON, SQL diagnostics or caller-supplied text.
    parentPort.postMessage({ id, error: !supported ? support : error.message === '无效的统计时间窗口。' ? error.message : unavailable });
  }
});
