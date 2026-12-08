import { rawQuotaPercent } from './quota-cycles.mjs';
import { healthStore, quotaStore } from './health-store.mjs';

const windows = ['primary', 'secondary'];

function validate(rows) {
  for (const row of rows) {
    if (typeof row.account !== 'string' || !/^[a-f0-9]{64}$/.test(row.owner) ||
        !Number.isFinite(row.started) || !Number.isFinite(row.at) ||
        (row.confirmedVersion !== undefined && !/^[a-f0-9-]{36}$/.test(row.confirmedVersion)) ||
        typeof row.blocked !== 'boolean' || !Array.isArray(row.required) ||
        !row.required.every(name => windows.includes(name))) {
      throw new Error('额度状态记录无效');
    }
  }
  return rows;
}

// A reset timestamp predicts when to refresh. Only an official reading can
// release a hold, including holds recorded by another gateway process.
export function quotaAvailability(root) {
  const store = quotaStore(root);
  function matchingFault(account, owner, usage, started, at) {
    if (usage.limitReached !== true) return;
    const resets = windows.flatMap(name => {
      const window = usage[name];
      const percent = window?.[rawQuotaPercent] ?? window?.usedPercent;
      const reset = Date.parse(window?.resetAt);
      return percent === 100 && reset > at ? [reset] : [];
    });
    if (!resets.length) return;
    let faults;
    try { faults = healthStore(root).read(); }
    catch { return; } // Keep the shared restriction until evidence can be read.
    return faults.find(f => f.id === account && f.owner === owner && f.reason === 'quota' &&
      !f.shared && !f.pendingPid && !f.trial && !f.leaseUntil && f.count === 1 &&
      f.since <= started && Number.isFinite(f.until) &&
      resets.some(reset => Math.floor(reset / 1000) === Math.floor(f.until / 1000)))?.version;
  }
  function record(account, owner, usage, started, at) {
    if (!owner || !usage || usage.error || usage.stale) return;
    const present = windows.filter(name => usage[name]);
    const empty = present.filter(name => usage[name].usedPercent >= 100);
    const blocked = usage.limitReached === true || empty.length > 0;
    const positive = present.length > 0 && present.every(name => {
      const { usedPercent, resetAt } = usage[name];
      const raw = Object.hasOwn(usage[name], rawQuotaPercent) ? usage[name][rawQuotaPercent] : usedPercent;
      return Number.isFinite(raw) && raw >= 0 && raw < 100 && usedPercent < 100 &&
        (!resetAt || Date.parse(resetAt) > at);
    });
    if (!blocked && !positive) return;
    const matched = matchingFault(account, owner, usage, started, at);
    store.change(rows => {
      validate(rows);
      const previous = rows.find(row => row.account === account && row.owner === owner);
      if (previous && started < previous.started) return rows;
      if (!blocked && previous?.blocked && (started < previous.at ||
          previous.required.some(name => !present.includes(name)))) return rows;
      const required = blocked ? [...new Set([...(previous?.required ?? []), ...present])] : [];
      const others = rows.filter(row => row.account !== account || row.owner !== owner);
      // Keep the proof after recovery so the old fault cannot block the pool
      // again. Every subsequent upstream fault receives a new version.
      const confirmedVersion = matched ?? previous?.confirmedVersion;
      return [...others, { account, owner, started, at, blocked, required, confirmedVersion }];
    });
  }
  function snapshot() {
    let rows;
    try { rows = validate(store.read()); }
    catch (cause) {
      throw Object.assign(new Error('额度状态不可读', { cause }), { code: 'quota_state_unavailable' });
    }
    const accounts = new Map();
    for (const row of rows) {
      if (!accounts.has(row.account)) accounts.set(row.account, new Map());
      accounts.get(row.account).set(row.owner, row.blocked);
    }
    return accounts;
  }
  function confirmedFaults(identity) {
    const rows = validate(store.read());
    return fault => rows.some(row => row.account === fault.id && row.owner === fault.owner &&
      row.confirmedVersion === fault.version && identity(row.account) === row.owner);
  }
  return { record, snapshot, confirmedFaults };
}
