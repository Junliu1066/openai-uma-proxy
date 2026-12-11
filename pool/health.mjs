import { createHash, randomUUID } from 'node:crypto';
import { routingIdentity, validId } from './accounts.mjs';
import { modelId } from './observe.mjs';
import { quotaAvailability } from './quota-availability.mjs';
import { healthStore } from './health-store.mjs';
import { readCredential } from '../admin/usage.mjs';

// Only retain normalized causes and deadlines. Upstream messages may contain user data.
const labels = {
  overload: '上游过载', rate: '请求限流', quota: '额度耗尽', auth: '授权失效，请重新授权',
  quality: '模型质量隔离，需人工核查', model: '模型不可用或无权限', connection: '账号实例连接失败', temporary: '上游暂时不可用',
};
const minute = 60_000;
const validTime = value => Number.isFinite(value) && value >= 0 && value <= 8.64e15;

function httpDate(value) {
  const time = Date.parse(value);
  return new Date(time).toUTCString() === value ? time : NaN;
}

function retryTime(value, now) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const seconds = /^\d+(\.\d+)?$/.test(String(value));
  const time = seconds ? now + Math.ceil(Number(value) * 1000) : httpDate(value);
  return validTime(time) ? Math.max(now, time) : null;
}

export function failureOf(status, payload, headers = {}, now = Date.now()) {
  const error = payload?.response?.error ?? payload?.error ?? payload;
  const code = error?.code;
  const type = error?.type;
  const message = typeof error?.message === 'string' ? error.message : '';
  const unavailable = /^(auth_unavailable: )?no auth available\b/i.test(message);
  const transportFault = text => /tls handshake|handshake failure|unexpected (?:eof|end of file)|\beof\b|connection reset|broken pipe|dial tcp|i\/o timeout|proxyconnect|no such host|connection refused|network is unreachable|server sent goaway/i.test(text);
  const matches = (...codes) => codes.includes(code) || codes.includes(type);
  let reason;
  if (matches('usage_limit_reached', 'insufficient_quota') || unavailable && /last upstream error: usage_limit_reached\b/.test(message)) reason = 'quota';
  else if (status === 429 || matches('rate_limit_exceeded')) reason = 'rate';
  else if (status === 401) reason = 'auth';
  else if (status === 403) reason = 'model';
  else if (matches('server_is_overloaded') || unavailable && /last upstream error: server_is_overloaded\b/.test(message)) reason = 'overload';
  else if (matches('token_expired', 'invalid_token', 'token_revoked', 'token_invalidated', 'invalid_grant', 'refresh_token_reused')) reason = 'auth';
  else if (matches('model_not_found', 'model_not_supported', 'unsupported_model', 'model_access_denied')) reason = 'model';
  else if (matches('model_cooldown')) reason = 'temporary';
  else if (unavailable || matches('service_unavailable_error')) reason = 'temporary';
  // The account's own exit or relay never reached the model: nothing was
  // generated upstream, so only this account is paused and the request may move.
  else if (status >= 500 && transportFault(message)) reason = 'connection';
  else return null;

  const hints = [headers['retry-after'], error?.headers?.['retry-after'], error?.retry_after,
    error?.retry_after_seconds, error?.resets_in_seconds, error?.reset_in_seconds];
  const times = hints.map(value => retryTime(value, now)).filter(value => value !== null);
  for (const ms of [headers['retry-after-ms'], error?.headers?.['retry-after-ms'], error?.retry_after_ms]) {
    if ((typeof ms === 'number' || typeof ms === 'string') && /^\d+$/.test(ms) && validTime(now + Number(ms))) times.push(now + Number(ms));
  }
  for (const reset of [error?.resets_at, error?.reset_at]) {
    if (typeof reset !== 'number' && typeof reset !== 'string') continue;
    const zoned = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/i;
    const time = /^\d+$/.test(reset) ? Number(reset) * 1000 : zoned.test(reset) ? Date.parse(reset) : httpDate(reset);
    if (validTime(time) && time > now) times.push(time);
  }
  // A generic service failure may have occurred after work began.
  const replay = ![401, 403, 429].includes(status) &&
    (reason === 'overload' || reason === 'connection' || reason === 'temporary' && (unavailable || matches('model_cooldown')));
  const scope = error?.scope ?? error?.limit_scope ?? payload?.scope ?? headers['x-ratelimit-scope'];
  const shared = reason === 'quota' && (matches('insufficient_quota') ||
    (scope != null && !['user','account'].includes(scope)) ||
    error?.shared === true || payload?.shared === true ||
    /\b(shared|organization|organisation|project|workspace|global)\b/i.test(message));
  return { reason, until: times.length ? Math.max(...times) : null, replay, ...(shared && {shared:true}) };
}

const domainLimit = f => f.reason === 'rate' || f.reason === 'quota';
const faultKey = f => JSON.stringify([f.id, f.model, f.reason, domainLimit(f) ? null : f.owner ?? null, f.pendingPid === undefined ? null : f.version]);
const processActive = pid => {
  if (pid === undefined) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
};
const trialActive = f => processActive(f.trial?.pid);
const scoped = reason => ['overload', 'model', 'temporary', 'quality'].includes(reason);
const digest = value => value ? createHash('sha256').update(value).digest('hex') : null;
function validate(rows) {
  const seen = new Set();
  for (const f of rows) {
    if (!f || !validId(f.id) || (f.model !== null && !modelId(f.model)) || !Object.hasOwn(labels, f.reason) ||
        !validTime(f.since) || (f.until !== null && !validTime(f.until)) || !validTime(f.leaseUntil) ||
        !Number.isSafeInteger(f.count) || f.count < 1 || !/^[a-f\d-]{36}$/.test(f.version) ||
        (f.alternate !== null && !validId(f.alternate)) || ![null, 'pending', 'success', 'failed'].includes(f.outcome) ||
        (f.trial !== undefined && (!domainLimit(f) || !Number.isSafeInteger(f.trial?.pid) ||
          f.trial.pid <= 0 || !/^[a-f\d-]{36}$/.test(f.trial.token))) ||
        (f.pendingPid !== undefined && (!domainLimit(f) || !Number.isSafeInteger(f.pendingPid) || f.pendingPid <= 0)) ||
        (f.owner !== undefined && !/^[a-f\d]{64}$/.test(f.owner)) ||
        (f.credential !== null && !/^[a-f\d]{64}$/.test(f.credential)) || seen.has(faultKey(f))) throw Error('invalid health row');
    seen.add(faultKey(f));
  }
  return rows;
}

function localCredential(root, id) {
  try { return root && validId(id) ? readCredential(root, id).token : null; } catch { return null; }
}
export function createHealth({ root, now = Date.now, credential = id => localCredential(root, id), identity = id => root ? routingIdentity(root, id) : null } = {}) {
  const store = root ? healthStore(root) : null;
  const availability = root ? quotaAvailability(root) : null;
  let memory = [], broken = false, busy = false;
  // Keep the original fault on disk. The independent account quota hold is
  // enforced at dispatch until a later official reading confirms recovery.
  function activeFaults(rows) {
    if (!availability || !rows.some(f => f.reason === 'quota')) return rows;
    let confirmed, replaced;
    try {
      confirmed = availability.confirmedFaults(identity);
      // A fault recorded under a previous identity can never be confirmed, so a
      // newer official reading for the account's current identity replaces it.
      replaced = availability.replacedFaults(identity);
    } catch { return rows; }
    return rows.filter(f => f.reason !== 'quota' || f.shared || f.pendingPid || f.trial ||
      !f.owner || !(confirmed(f) || replaced(f)));
  }

  function read() {
    if (!broken) try {
      const rows = validate(store ? store.read() : memory);
      busy = false;
      return activeFaults(rows);
    } catch (e) { if (e.code === 'STATE_BUSY') busy = true; else broken = true; }
    return [];
  }
  function change(fn) {
    if (broken) return false;
    try {
      const apply = rows => {
        validate(rows);
        const active = activeFaults(rows);
        const retained = active === rows ? [] : rows.filter(row => !active.includes(row));
        fn(active);
        if (!retained.length) return validate(active);
        // Normal replacement by a newer fault for the same key still applies.
        const keys = new Set(active.map(faultKey));
        return validate([...active, ...retained.filter(row => !keys.has(faultKey(row)))]);
      };
      if (store) store.change(apply); else memory = apply(memory);
      return true;
    } catch { broken = true; return false; }
  }
  const matches = (fault, owner) => !fault.owner || fault.owner === owner;
  const provenLimit = (fault, owner) => fault.owner ? fault.owner === owner : !store;
  const relevant = (rows, id, model, unknown = false) => {
    const owner = identity(id);
    return rows.filter(f => f.id === id && (f.model === null || f.model === model || unknown) &&
      (domainLimit(f) || !owner || matches(f, owner)));
  };
  const capture = id => ({ owner: identity(id), credential: digest(credential(id)) });
  const same = (id, attempt) => attempt.owner === identity(id);
  const canRecord = (id, failure, attempt) => domainLimit(failure) || same(id, attempt);
  function allowed(id, model, generate = true) {
    return !relevant(read(), id, model, generate && !model).length && !broken && !busy;
  }
  function record(rows, id, model, failure, alternate, attempt, time = now(), pending = false) {
    const reason = failure.reason, scope = scoped(reason) ? model : null;
    const limit = domainLimit(failure);
    const prior = rows.find(f => f.pendingPid === undefined && f.id === id && f.model === scope && f.reason === reason &&
      (limit || (f.owner ?? null) === attempt.owner));
    const owner = limit && prior && !pending ? prior.owner : attempt.owner;
    const count = (prior?.count ?? 0) + 1;
    const indefinite = reason === 'quality' || reason === 'model' || (reason === 'quota' && (failure.until == null || prior?.until === null));
    const delay = Math.min(10, 2 ** Math.min(count - 1, 4)) * minute;
    const until = indefinite ? null : reason === 'auth' ? Math.max(prior?.until ?? 0, failure.until ?? 0) || null
      : Math.max(prior?.until ?? 0, failure.until ?? time + delay);
    const entry = { id, model: scope, reason, since: prior?.since ?? time, until, count, version: randomUUID(), leaseUntil: 0,
      ...(!pending && prior?.trial && { trial: prior.trial }), ...(pending && { pendingPid: process.pid }),
      alternate, outcome: alternate ? 'pending' : null, credential: reason === 'auth' ? attempt.credential : null,
      ...((failure.shared || prior?.shared) && { shared:true }), ...(owner && { owner }) };
    if (prior && !pending) rows[rows.indexOf(prior)] = entry; else rows.push(entry);
    return entry.version;
  }
  function beginLimit(id, model, failure, attempt = capture(id), time = now()) {
    if (!domainLimit(failure)) return null;
    // Give the in-flight response its own row so a concurrent observation
    // cannot absorb its provisional deadline into a lasting aggregate.
    let version;
    if (!change(rows => { version = record(rows, id, model, failure, null, attempt, time, true); })) return null;
    let done = false;
    return (final = failure) => {
      if (done) return;
      done = true;
      const saved = change(rows => {
        const index = rows.findIndex(f => f.version === version);
        if (index === -1) return;
        rows.splice(index, 1);
        record(rows, id, model, domainLimit(final) ? final : failure, null, attempt, time);
      });
      if (!saved) console.warn('限流结果未能保存，已暂停路由，请核查健康状态存储。');
      return saved;
    };
  }
  function acquire(id, model, generate) {
    if (!allowed(id, model, generate)) return null;
    const attempt = capture(id);
    let done = false;
    return (failure, _success, alternate = null) => {
      if (done) return;
      done = true;
      if (!failure || !canRecord(id, failure, attempt) || (!generate && scoped(failure.reason))) return;
      let version;
      if (change(rows => { version = record(rows, id, model, failure, alternate, attempt); }) && alternate) return ok => change(rows => {
        const current = rows.find(f => f.version === version);
        if (current) current.outcome = ok ? 'success' : 'failed';
      });
    };
  }
  function due(f, time) {
    if (processActive(f.pendingPid) || trialActive(f) || f.leaseUntil > time || ['model', 'quality'].includes(f.reason)) return false;
    if (f.reason === 'auth') {
      const current = digest(credential(f.id));
      return Boolean(f.credential && current && current !== f.credential && (f.until ?? 0) <= time);
    }
    return f.until !== null && f.until <= time;
  }
  const sharedProven = rows => rows.filter(domainLimit).every(f => provenLimit(f, identity(f.id)));
  function trialAccounts(rows) {
    const limits = rows.filter(domainLimit);
    return sharedProven(limits) && limits.every(f => due(f, now())) ? new Set(limits.map(f => f.id)) : new Set();
  }
  function beginTrial(id, model) {
    const attempt = capture(id);
    const ready = rows => same(id, attempt) && model && trialAccounts(rows).has(id) &&
      relevant(rows, id, model).every(f => domainLimit(f) && provenLimit(f, attempt.owner));
    if (!ready(read())) return null;
    const token = randomUUID();
    let versions;
    if (!change(rows => {
      if (!ready(rows)) return;
      const limits = rows.filter(f => f.id === id && domainLimit(f));
      versions = limits.map(f => f.version);
      for (const f of limits) f.trial = { pid: process.pid, token };
    }) || !versions) return null;
    let done = false;
    return (failure, success) => {
      if (done) return;
      done = true;
      change(rows => {
        const owned = rows.filter(f => f.trial?.token === token);
        const current = relevant(rows, id, model);
        if (failure && canRecord(id, failure, attempt)) record(rows, id, model, failure, null, attempt);
        else if (success && same(id, attempt) && current.length === versions.length &&
            current.every(f => f.trial?.token === token && versions.includes(f.version))) {
          for (const f of owned) rows.splice(rows.indexOf(f), 1);
        }
        for (const f of rows) if (f.trial?.token === token) delete f.trial;
      });
    };
  }
  function beginProbe(id, model, { requireModelFault = false } = {}) {
    const attempt = capture(id);
    const ready = rows => {
      const list = relevant(rows, id, model);
      if (!same(id, attempt) || list.some(f => domainLimit(f) ? !provenLimit(f, attempt.owner) : !matches(f, attempt.owner)) ||
          (list.some(domainLimit) && (!sharedProven(rows) || rows.some(trialActive)))) return null;
      if (requireModelFault && !list.some(f => f.model === model) &&
          !list.every(f => f.model === null && f.reason === 'connection')) return null;
      return list.length && list.every(f => due(f, now())) && list;
    };
    if (!ready(read())) return null;
    let versions;
    change(rows => {
      const list = ready(rows);
      if (!list) return;
      versions = list.map(f => { f.leaseUntil = now() + minute; return f.version = randomUUID(); });
    });
    if (!versions || broken) return null;
    let done = false;
    return (failure, success) => {
      if (done) return;
      done = true;
      let cleared = false;
      const saved = change(rows => {
        const list = relevant(rows, id, model);
        const stillCurrent = list.length === versions.length && list.every(f => versions.includes(f.version));
        if (failure && canRecord(id, failure, attempt)) record(rows, id, model, failure, null, attempt);
        else if (success && same(id, attempt) && stillCurrent && list.every(f => f.leaseUntil > now() && (f.reason !== 'auth' || due({ ...f, leaseUntil: 0 }, now())))) {
          for (const f of list) rows.splice(rows.indexOf(f), 1);
          cleared = true;
        }
        for (const f of rows) if (versions.includes(f.version)) f.leaseUntil = 0;
      });
      return saved && cleared;
    };
  }
  function readSnapshot() {
    const faults = read().filter(f => {
      const owner = identity(f.id);
      return domainLimit(f) || !owner || matches(f, owner);
    }).map(f => ({ id: f.id, model: f.model, reason: f.reason, message: labels[f.reason], since: f.since,
      until: f.until, probing: f.leaseUntil > now() || trialActive(f), alternate: f.alternate, outcome: f.outcome,
      // Callers decide whether a pause belongs to one account or the whole
      // domain, so ownership and shared scope stay visible here.
      ...(f.owner && { owner: f.owner }), ...(f.shared && { shared: true }),
      ...(processActive(f.pendingPid) && { pending: true }),
      ...(f.reason === 'quality' && { version: f.version }) }));
    return { faults, storageOK: !broken && !busy };
  }
  const snapshot = () => readSnapshot().faults;
  function releaseQuality(id, model, version) {
    let removed = false;
    const saved = change(rows => {
      const i = rows.findIndex(f => f.reason === 'quality' && f.id === id && f.model === model && f.version === version && matches(f, identity(id)));
      if (i !== -1) { rows.splice(i, 1); removed = true; }
    });
    return saved && removed;
  }
  function unavailable(ids, model) {
    const rows = read(), causes = new Set();
    let earliest = Infinity;
    for (const id of ids) {
      const list = relevant(rows, id, model, !model);
      if (!list.length) continue;
      for (const f of list) causes.add(labels[f.reason]);
      earliest = Math.min(earliest, Math.max(...list.map(f => f.until ?? Infinity)));
    }
    const wait = !broken && Number.isFinite(earliest) && earliest > now() ? Math.ceil((earliest - now()) / 1000) : null;
    return { wait, message: broken ? '健康状态存储不可用，已停止路由。' : '当前没有可用账号。' + ([...causes].join('、') || '请检查账号是否已启用并运行') };
  }
  return { acquire, allowed, beginLimit, beginTrial, trialAccounts: () => trialAccounts(read()), beginProbe, unavailable, snapshot, readSnapshot, releaseQuality,
    sharedProven: () => { const rows = read(); return !broken && !busy && sharedProven(rows); },
    capture,
    recordFailure: (id, model, failure, attempt = capture(id)) =>
      canRecord(id, failure, attempt) && change(rows => record(rows, id, model, failure, null, attempt)),
    storageOK: () => { read(); return !broken && !busy; },
    quarantine: (id, model, attempt = capture(id)) => modelId(model) && same(id, attempt) && change(rows => {
      if (!relevant(rows, id, model).length) record(rows, id, model, { reason: 'quality' }, null, attempt);
    }),
  };
}
