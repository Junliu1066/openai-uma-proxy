import { quotaRows, markQuotaGap } from './quota-cycles.mjs';
import { Worker } from 'node:worker_threads';

const MAX_WRITES = 512;
const MAX_QUERIES = 8;
const labels = ['platform', 'account', 'group', 'model', 'protocol', 'errorType'];
const numbers = ['inputTokens', 'outputTokens', 'cachedTokens', 'reasoningTokens', 'ttftMs', 'outputMs', 'durationMs'];

// Project only bounded metadata before structured clone. Never send arbitrary caller objects.
function project(row) {
  if (!Number.isSafeInteger(row?.at) || row.at < 0 || row.at > 8640000000000000) return null;
  if (row.errorType === 'completion_unknown' ? row.success !== null : typeof row.success !== 'boolean') return null;
  // Keep the existing NOT NULL column. Only the reserved error code marks an unknown outcome.
  const result = { at: row.at, success: Number(row.success), retried: Number(row.retried === true) };
  for (const key of labels) {
    const value = row[key];
    result[key] = typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/u.test(value) ? value : null;
  }
  result.owner = typeof row.owner === 'string' && /^[a-f0-9]{64}$/.test(row.owner) ? row.owner : null;
  result.task = typeof row.task === 'string' && /^[a-f0-9]{12}$/.test(row.task) ? row.task : null;
  const reason = typeof row.routeReason === 'string' ? row.routeReason.replace(/^(seed|tool|reply)\//,'') : null;
  result.routeReason = ['pinned','busy','fixed','new','stay','default','warning','reserve','low','empty','unavailable','retry','parent','missing_parent','owner_legacy','owner_missing','owner_ambiguous','owner_changed','owner_unavailable','conflict','storage'].includes(reason) ? row.routeReason : null;
  result.platform ??= 'OpenAI';
  for (const key of numbers) {
    const n = row[key];
    result[key] = Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER && (key.endsWith('Ms') || Number.isInteger(n)) ? n : null;
  }
  if (result.inputTokens !== null && result.cachedTokens > result.inputTokens) result.cachedTokens = null;
  if (result.outputTokens !== null && result.reasoningTokens > result.outputTokens) result.reasoningTokens = null;
  return result;
}

export function createHistory(root) {
  let worker, closed, closing, failed, writes = 0, dropped = 0, lastWarning = -Infinity, next = 0;
  const pending = new Map();
  function warn() {
    if (performance.now() - lastWarning < 60_000) return;
    lastWarning = performance.now();
    setImmediate(() => console.warn('历史统计不可用或队列已满；代理请求不受影响。')).unref();
  }
  function lost() { dropped++; warn(); return false; }
  // Collapse a burst into one conservative interval; never enqueue one message per dropped request.
  const gaps = new Map();
  let gapWrites = 0, scheduled = false;
  function missing(row) {
    markQuotaGap(gaps, row);
    if (!scheduled && !writes && !failed) {
      scheduled = true;
      setImmediate(() => {
        scheduled = false;
        if (!closed && !failed && gaps.size) {
          try { flushGap(start()); } catch { warn(); }
        }
      });
    }
    return lost();
  }
  function flushGap(target) {
    if (!gaps.size) return;
    target.ref();
    target.postMessage({ id: -1, kind: 'gap', row: [...gaps.values()] });
    gapWrites++;
    gaps.clear();
  }
  function start() {
    if (failed) throw new Error('历史统计工作线程不可用。');
    if (worker) return worker;
    worker = new Worker(new URL('./history-worker.mjs', import.meta.url), { workerData: { root }, execArgv: [] });
    worker.on('message', ({ id, result, error }) => {
      if (id === 0) { writes--; if (error) lost(); if (!closed) flushGap(worker); }
      else if (id === -1) { gapWrites--; if (error) warn(); }
      else {
        const request = pending.get(id);
        pending.delete(id);
        if (error) request?.reject(new Error(error));
        else request?.resolve(result);
      }
      if (!pending.size && !writes && !gapWrites) worker.unref();
    });
    const stop = () => {
      if (failed) return;
      failed = true;
      dropped += writes;
      if (writes || pending.size) warn();
      writes = 0;
      for (const request of pending.values()) request.reject(new Error('历史统计工作线程已停止。'));
      pending.clear();
    };
    worker.on('error', stop);
    worker.on('exit', stop);
    return worker;
  }
  function request(kind, filters) {
    return new Promise((resolve, reject) => {
      const target = start(), id = ++next;
      target.ref();
      flushGap(target);
      target.postMessage({ id, kind, filters });
      pending.set(id, { resolve, reject });
    });
  }
  return {
    recordQuota(account, owner, usage, startAt, at) {
      try {
        const rows = quotaRows(account, owner, usage, startAt, at);
        if (!rows.length) return false;
        if (closed) return lost();
        if (writes >= MAX_WRITES) return missing({account, owner, at:startAt, durationMs:at-startAt});
        const target = start();
        target.ref();
        target.postMessage({ id: 0, kind: 'quota-write', row: rows });
        writes++;
        return true;
      } catch { return missing({account, owner, at:startAt, durationMs:at-startAt}); }
    },
    async quotaCycles(account, owner) {
      if (closed || pending.size >= MAX_QUERIES) throw new Error('历史统计已关闭或查询繁忙。');
      return request('quota-read', { account, owner });
    },
    record(row) {
      try {
        if (closed) return lost();
        if (writes >= MAX_WRITES) return missing(row);
        const value = project(row);
        if (!value) return missing(row);
        const target = start();
        target.ref();
        target.postMessage({ id: 0, kind: 'record', row: value });
        writes++;
        return true;
      } catch { return missing(row); }
    },
    async query(filters = {}) {
      if (closed || pending.size >= MAX_QUERIES) throw new Error('历史统计已关闭或查询繁忙。');
      const selected = {};
      for (const key of ['range', 'grain', 'platform', 'group', 'model']) {
        if (filters[key] == null || filters[key] === '') continue;
        if (typeof filters[key] !== 'string' || filters[key].length > 200) throw new Error('无效统计筛选条件。');
        selected[key] = filters[key];
      }
      const result = await request('query', selected);
      return { ...result, dropped }; // Loss counter is process-local, not a historical request count.
    },
    close() {
      closed = true;
      return closing ??= !failed && (worker || gaps.size) ? request('close') : Promise.resolve();
    },
  };
}
