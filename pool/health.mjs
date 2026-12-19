import { createHash, randomUUID } from 'node:crypto';
import { routingIdentity } from './account-identity.mjs';
import { validId } from './account-catalog.mjs';
import { modelId } from './observe.mjs';
import { quotaAvailability, validReadingVersion } from './quota-availability.mjs';
import { healthStore } from './health-store.mjs';
import { relayDelivery, retryVeto } from './delivery.mjs';
import { readCredential } from './credential-reader.mjs';
import { claims } from './workspace-claims.mjs';
import { retryTime, validTime } from './retry-time.mjs';
import {
  isLimit as domainLimit, isTransientFault, isRequestTrialFault, recoveryPhase,
} from './fault-policy.mjs';

// Only retain normalized causes and deadlines. Upstream messages may contain user data.
const labels = {
  overload: '上游过载', rate: '请求限流', quota: '额度耗尽', auth: '授权失效，请重新授权',
  quality: '模型质量隔离，需人工核查', model: '模型不可用或无权限', connection: '账号实例连接失败', temporary: '上游暂时不可用',
};
const missingModel = f => f.reason === 'model' && f.detail === 'model_not_found';
const faultLabel = f => missingModel(f) ? '上次请求未找到模型' : f.reason === 'temporary' && f.detail === 'h2_protocol'
  ? '上次请求：上游 HTTP/2 协议错误' : labels[f.reason];
const minute = 60_000;

export function failureOf(status, payload, headers = {}, now = Date.now()) {
  const error = payload?.response?.error ?? payload?.error ?? payload;
  const code = error?.code;
  const type = error?.type;
  const message = typeof error?.message === 'string' ? error.message : '';
  const unavailable = /^(auth_unavailable: )?no auth available\b/i.test(message);
  const delivery = relayDelivery(status, payload);
  // A reset HTTP/2 stream may already have delivered the POST. Never infer
  // that replay is safe from a relay's subsequent "no auth available" wrapper.
  const h2Protocol = status >= 500 && /\bstream error: stream ID \d+; PROTOCOL_ERROR; received from peer\)?$/i.test(message);
  const matches = (...codes) => codes.includes(code) || codes.includes(type);
  const sources = [payload, payload?.response, payload?.error, payload?.response?.error];
  const billing = sources.some(source => source?.code === 'insufficient_quota' ||
    source?.type === 'insufficient_quota');
  let reason;
  if (billing || matches('usage_limit_reached') ||
      unavailable && /last upstream error: usage_limit_reached\b/.test(message)) {
    reason = 'quota';
  }
  else if (status === 429 || matches('rate_limit_exceeded')) reason = 'rate';
  else if (status === 401) reason = 'auth';
  else if (status === 403) reason = 'model';
  else if (matches('token_expired', 'invalid_token', 'token_revoked', 'token_invalidated', 'invalid_grant', 'refresh_token_reused')) reason = 'auth';
  else if (matches('model_not_found', 'model_not_supported', 'unsupported_model', 'model_access_denied') ||
      payload?.error?.code === 'model_not_found') reason = 'model';
  else if (matches('server_is_overloaded') || unavailable && /last upstream error: server_is_overloaded\b/.test(message)) reason = 'overload';
  else if (h2Protocol || matches('model_cooldown')) reason = 'temporary';
  else if (unavailable || matches('service_unavailable_error')) reason = 'temporary';
  else if (delivery) reason = 'connection';
  else if (status !== 503) {
    return null;
  }

  const retryMs = value => /^\d+$/.test(value) && validTime(now + Number(value))
    ? now + Number(value) : null;
  const times = [retryTime(headers['retry-after'], now), retryMs(headers['retry-after-ms'])]
    .filter(value => value !== null);
  // Only actual response headers can classify an otherwise unknown 503.
  if (!reason) {
    if (!times.length) {
      return null;
    }
    reason = 'temporary';
  }
  const hints = [error?.headers?.['retry-after'], error?.retry_after, error?.retry_after_seconds,
    error?.resets_in_seconds, error?.reset_in_seconds];
  times.push(...hints.map(value => retryTime(value, now)).filter(value => value !== null));
  const bodyMs = retryMs(error?.headers?.['retry-after-ms']);
  if (bodyMs !== null) {
    times.push(bodyMs);
  }
  for (const reset of [error?.resets_at, error?.reset_at]) {
    const time = /^\d+$/.test(reset) ? Number(reset) * 1000 : Date.parse(reset);
    if (validTime(time) && time > now) times.push(time);
  }
  const retryForbidden = retryVeto(headers);
  const replay = status >= 500 && !retryForbidden && delivery !== 'unknown' && !h2Protocol &&
    (reason === 'overload' || reason === 'connection' && delivery === 'not_sent' ||
     reason === 'temporary' && matches('model_cooldown'));
  // Account scope is never a veto on independent shared evidence.
  const broad = scope => scope != null && !['user','account'].includes(scope);
  const shared = reason === 'quota' && (billing || broad(headers['x-ratelimit-scope']) ||
    sources.some(source => source?.shared === true ||
      broad(source?.scope) || broad(source?.limit_scope) || broad(source?.headers?.['x-ratelimit-scope']) ||
      (typeof source?.message === 'string' && /\b(shared|organization|organisation|project|workspace|global)\b/i.test(source.message))));
  // Only the direct error envelope can establish a missing model. A denial or
  // conflicting wrapper must not turn into permission to send a paid probe.
  const missing = reason === 'model' && (status === 400 || status === 404) &&
    payload?.error === error && code === 'model_not_found' && (type == null || type === 'invalid_request_error' || type === code) &&
    payload.response?.error == null && payload.code == null && (payload.type == null || payload.type === 'error') &&
    [payload.status, payload.status_code, error.status, error.status_code].every(value => value == null || value === status) &&
    (error.message == null || typeof error.message === 'string') && !unavailable &&
    !/\b(?:access|denied|permissions?|forbidden|unauthorized|not[\s-]+(?:authorized|allowed|permitted|entitled|supported)|unsupported)\b|无权|权限|未授权|拒绝访问|不允许|不支持/i
      .test(message.replace(/does not exist or you do not have access/i, '').replaceAll('_', ' '));
  return { reason, until: !billing && times.length ? Math.max(...times) : null, replay,
    ...(retryForbidden && { retryForbidden }), ...(delivery === 'unknown' && { delivery }),
    ...(reason === 'model' && { detail: missing ? 'model_not_found' : 'model_denied' }),
    ...(reason === 'temporary' && h2Protocol && { detail: 'h2_protocol' }), ...(shared && {shared:true}) };
}

const exactOverload = f => f.reason === 'overload' && f.model !== null && Boolean(f.owner);
const backoff = count => Math.min(10, 2 ** Math.min(count - 1, 4)) * minute;
const faultKey = f => JSON.stringify([f.id, f.model, f.reason, domainLimit(f) ? null : f.owner ?? null, f.pendingPid === undefined ? null : f.version]);
const processActive = pid => {
  if (pid === undefined) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
};
// Legacy readers reject `trial` on connection/temporary, but accept extra fields.
const trialKey = f => domainLimit(f) || exactOverload(f) ? 'trial' : 'transientTrial';
const trialOf = f => f.trial ?? f.transientTrial;
const trialActive = f => processActive(trialOf(f)?.pid);
const validTrial = t => Number.isSafeInteger(t?.pid) && t.pid > 0 && /^[a-f\d-]{36}$/.test(t.token);
const scoped = reason => ['overload', 'model', 'temporary', 'quality'].includes(reason);
const digest = value => value ? createHash('sha256').update(value).digest('hex') : null;
function validate(rows) {
  const seen = new Set();
  for (const f of rows) {
    if (!f || !validId(f.id) || (f.model !== null && !modelId(f.model)) || !Object.hasOwn(labels, f.reason) ||
        !validTime(f.since) || (f.until !== null && !validTime(f.until)) || !validTime(f.leaseUntil) ||
        (f.reason === 'model' && f.detail !== undefined && !['model_not_found', 'model_denied'].includes(f.detail)) ||
        (f.detail === 'model_not_found' && (!missingModel(f) || !f.model || !f.owner || f.until === null || f.until < f.since + minute)) ||
        (f.trialRate !== undefined && (!missingModel(f) || !/^[a-f\d-]{36}$/.test(f.trialRate))) ||
        (f.move !== undefined && (f.reason !== 'rate' || !f.owner || !/^[a-f\d]{64}$/.test(f.move))) ||
        !Number.isSafeInteger(f.count) || f.count < 1 || !/^[a-f\d-]{36}$/.test(f.version) ||
        (f.alternate !== null && !validId(f.alternate)) || ![null, 'pending', 'success', 'failed'].includes(f.outcome) ||
        (f.trial !== undefined && (trialKey(f) !== 'trial' || !validTrial(f.trial))) ||
        (f.transientTrial !== undefined && (trialKey(f) !== 'transientTrial' || !f.owner ||
          !isRequestTrialFault(f) || !validTrial(f.transientTrial))) ||
        (f.pendingPid !== undefined && (!domainLimit(f) || !Number.isSafeInteger(f.pendingPid) || f.pendingPid <= 0)) ||
        (f.owner !== undefined && !/^[a-f\d]{64}$/.test(f.owner)) ||
        (f.credential !== null && !/^[a-f\d]{64}$/.test(f.credential)) || seen.has(faultKey(f))) throw Error('invalid health row');
    seen.add(faultKey(f));
  }
  return rows;
}
export { validate as validateHealthRows };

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
    return rows.filter(f => f.reason !== 'quota' || f.count !== 1 || f.shared || f.pendingPid || f.trial ||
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
    // A late missing-model response cannot downgrade a real denial or an
    // unclassified legacy hold. Only explicit offline evidence can upgrade it.
    const missing = missingModel(failure) && owner && modelId(scope) && (!prior || missingModel(prior));
    const indefinite = reason === 'quality' || (reason === 'model' && !missing) ||
      (reason === 'quota' && (failure.shared || prior?.shared || failure.until == null ||
        prior?.until === null));
    const delay = backoff(count);
    const until = indefinite ? null : reason === 'auth' ? Math.max(prior?.until ?? 0, failure.until ?? 0) || null
      : Math.max(prior?.until ?? 0, failure.until ?? time + delay, missing ? time + delay : 0);
    const entry = { id, model: scope, reason, since: prior?.since ?? time, until, count, version: randomUUID(), leaseUntil: 0,
      ...(reason === 'model' && { detail: missing ? 'model_not_found' : 'model_denied' }),
      ...(reason === 'temporary' && failure.detail === 'h2_protocol' && { detail: 'h2_protocol' }),
      ...(!pending && prior && trialOf(prior) && { [trialKey(prior)]: trialOf(prior) }),
      ...(pending && { pendingPid: process.pid }),
      alternate, outcome: alternate ? 'pending' : null, credential: reason === 'auth' ? attempt.credential : null,
      ...((failure.shared || prior?.shared) && { shared:true }), ...(owner && { owner }) };
    if (missing && prior?.trialRate) entry.trialRate = prior.trialRate;
    if (!pending && reason === 'rate' && attempt.move && owner && owner === attempt.owner &&
        (!prior || prior.move === digest(prior.version + ':' + attempt.move))) {
      // No plaintext task or previous account. Lease/version replacement invalidates the proof.
      entry.move = digest(entry.version + ':' + attempt.move);
    }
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
      let committed;
      const saved = change(rows => {
        const index = rows.findIndex(f => f.version === version);
        if (index === -1) return;
        rows.splice(index, 1);
        committed = record(rows, id, model, domainLimit(final) ? final : failure, null, attempt, time);
      });
      if (!saved) console.warn('限流结果未能保存，已暂停路由，请核查健康状态存储。');
      return saved && committed;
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
  function recoveryEvidence(f, time) {
    const evidence = { probing: f.leaseUntil > time || trialActive(f) };
    if (processActive(f.pendingPid)) evidence.pending = true;
    if (f.reason === 'auth') {
      // Record the rejected token's digest even when it has expired, but
      // never accept a replacement with an already elapsed expiry as proof.
      const token = credential(f.id);
      const current = digest(token);
      const expires = claims(token)?.expires;
      evidence.credentialChanged = Boolean(f.credential && current && current !== f.credential &&
        (expires === undefined || Number.isFinite(expires) && expires * 1000 > time));
    }
    return evidence;
  }
  function due(f, time) {
    return recoveryPhase({ ...f, ...recoveryEvidence(f, time) }, time) === 'due';
  }
  const sharedProven = rows => rows.filter(domainLimit).every(f => provenLimit(f, identity(f.id)));
  function sharedLimits(rows, scopeQuota) {
    const accountOnly = quotaScope(scopeQuota);
    return rows.filter(f => domainLimit(f) && !accountOnly(f));
  }
  function trialAccounts({ scopeQuota = false } = {}) {
    const limits = sharedLimits(read(), scopeQuota);
    if (broken || busy || !sharedProven(limits) || !limits.every(f => due(f, now()))) {
      return new Set();
    }
    return new Set(limits.map(f => f.id));
  }
  function migrationTrial(proof, model) {
    if (!proof || !model) return;
    const limit = read().find(f => f.reason === 'rate' && f.move && f.owner && !f.pendingPid &&
      f.until !== null && now() <= f.until + 15 * minute && f.move === digest(f.version + ':' + proof));
    if (limit) return {id:limit.id, owner:limit.owner, model, version:limit.version};
  }
  function beginTrial(id, model, expected, { scopeQuota = false } = {}) {
    return reserveTrial(id, model, { domain: true, expected, scopeQuota });
  }
  // A resident question is not business traffic. It may prove exactly one
  // unmerged quota, never an account-wide 503 or a second, unrelated failure.
  function idleQuotaTarget(list, limits) {
    const [fault] = list;
    return list.length === 1 && limits.length === 1 && limits[0] === fault &&
      fault.reason === 'quota' && fault.model === null && !fault.shared && fault.count === 1 &&
      fault.pendingPid === undefined && Number.isFinite(fault.until) ? fault : null;
  }
  // Optional state may have changed on disk while the question was in flight.
  // Never coerce its fields or let damaged metadata poison the shared write lock.
  function validIdleQuota(last, since) {
    return validReadingVersion(last?.readingVersion) && Number.isSafeInteger(last.count) &&
      last.count >= 1 && last.count <= 5 && Number.isSafeInteger(last.at) && last.at >= since &&
      validTime(last.nextAt) && last.nextAt === last.at + backoff(last.count);
  }
  function idleReading(fault, time, sent) {
    const reading = availability?.trialReading(fault, time);
    if (!reading) return null;
    const last = fault.idleQuota;
    if (last === undefined) return sent ? null : reading.version;
    if (!validIdleQuota(last, fault.since) || last.at > time) return null;
    if (sent) return last.readingVersion === reading.version ? reading.version : null;
    return time >= last.nextAt && reading.started > last.at && reading.version !== last.readingVersion
      ? reading.version : null;
  }
  function idleQuotaCandidate(id, model) {
    if (!availability || !modelId(model)) return null;
    const rows = read(), time = now();
    if (busy || broken) return null;
    const fault = idleQuotaTarget(relevant(rows, id, model), sharedLimits(rows, true));
    if (!fault?.owner || fault.owner !== identity(id) || !due(fault, time)) return null;
    const readingVersion = idleReading(fault, time, false);
    if (!readingVersion) return null;
    return { id, model, owner:fault.owner, version:fault.version, readingVersion };
  }
  function beginIdleQuotaTrial(id, model, proof) {
    if (!proof || proof.id !== id || proof.model !== model || !proof.readingVersion) return null;
    return reserveTrial(id, model, { domain:true, scopeQuota:true, background:true, idleQuota:{...proof} });
  }
  function beginTransientTrial(id, model, owner, { scopeQuota = false, background = false } = {}) {
    return reserveTrial(id, model, { owner, scopeQuota, background });
  }
  function beginOverloadTrial(id, model, owner) {
    return reserveTrial(id, model, { owner, overloadOnly: true });
  }
  function reserveTrial(id, model, { owner, domain, expected, scopeQuota, overloadOnly, background, idleQuota }) {
    const transient = background ? isTransientFault : isRequestTrialFault;
    const attempt = capture(id);
    if (!modelId(model) || !attempt.owner || (!domain && owner !== attempt.owner)) {
      return null;
    }
    const token = randomUUID();
    const mine = f => trialOf(f)?.token === token;
    let sent = false, done = false;
    function targets(rows) {
      if (!same(id, attempt)) {
        return null;
      }
      const list = relevant(rows, id, model);
      const limits = sharedLimits(rows, scopeQuota);
      const time = now();
      // A crashed writer's provisional limit still needs a real trial. Only a
      // live writer can refine the response; a missing deadline remains a veto.
      const ready = f => mine(f)
        ? !processActive(f.pendingPid) && f.leaseUntil <= time && (sent || f.until <= time)
        : due(f, time);
      if (!list.length || !list.every(f => f.owner === attempt.owner && ready(f) &&
          (transient(f) || domain && limits.includes(f)))) {
        return null;
      }
      if (overloadOnly && (list.length !== 1 || !exactOverload(list[0]))) {
        return null;
      }
      if (idleQuota) {
        const fault = idleQuotaTarget(list, limits);
        if (!fault || fault.owner !== idleQuota.owner || fault.version !== idleQuota.version ||
            idleReading(fault, time, sent) !== idleQuota.readingVersion) return null;
      }
      if (domain) {
        if (!list.some(domainLimit) || !sharedProven(limits) || !limits.every(ready)) {
          return null;
        }
        if (expected && (expected.id !== id || expected.owner !== attempt.owner ||
            expected.model !== model || !list.some(f => f.reason === 'rate' &&
              f.version === expected.version))) {
          return null;
        }
      } else if (limits.length) {
        return null;
      }
      return { list, limits };
    }
    const initial = targets(read());
    if (!initial || broken || busy) {
      return null;
    }
    // Capture values, not row references: the in-memory store mutates its rows in place.
    const versions = new Set(initial.list.map(f => f.version));
    const domainVersions = new Set(initial.limits.map(f => f.version));
    function checked(rows, reserved) {
      const current = targets(rows);
      if (!current || current.list.length !== versions.size || current.limits.length !== domainVersions.size ||
          !current.limits.every(f => domainVersions.has(f.version)) ||
          !current.list.every(f => versions.has(f.version) && (!reserved || mine(f)))) {
        return null;
      }
      return current.list;
    }
    let reserved = false;
    const locked = change(rows => {
      const list = checked(rows, false);
      if (!list) {
        return;
      }
      for (const f of list) {
        f[trialKey(f)] = { pid: process.pid, token };
      }
      reserved = true;
    });
    if (!locked || !reserved) {
      return null;
    }
    function finish(failure, success) {
      if (done) {
        return false;
      }
      done = true;
      let cleared = false;
      const saved = change(rows => {
        const list = sent && checked(rows, true);
        if (list && success && !failure) {
          for (const f of list) {
            rows.splice(rows.indexOf(f), 1);
          }
          cleared = true;
        } else if (sent) {
          // A changed domain vetoes success, but cannot erase a local refusal.
          // A changed owner or superseded lease must not replace newer evidence.
          const original = rows.filter(f => mine(f) && versions.has(f.version));
          const ownsAttempt = original.length === versions.size && same(id, attempt);
          if (idleQuota && ownsAttempt) {
            const last = original[0].idleQuota;
            if (validIdleQuota(last, original[0].since) && last.readingVersion === idleQuota.readingVersion) {
              last.at = Math.max(last.at, now());
              last.nextAt = last.at + backoff(last.count);
            }
          }
          // Merging another quota changes its version but retains our token.
          // It vetoes clearance, not independent refusals for this same owner.
          const retainedLease = idleQuota && rows.some(f => mine(f) && f.id === id &&
            f.reason === 'quota' && f.owner === attempt.owner) && same(id, attempt);
          const newRejection = failure && (ownsAttempt || retainedLease) &&
            !relevant(rows, id, model).some(f => f.reason === failure.reason);
          if (failure && (domainLimit(failure) || newRejection)) {
            const next = record(rows, id, model, failure, null, attempt);
            const rate = list && list.find(f => f.reason === 'rate');
            if (missingModel(failure) && rate && !rate.shared && !rate.pendingPid &&
                domainVersions.size === 1) {
              const hold = rows.find(f => f.version === next);
              if (missingModel(hold)) {
                hold.trialRate = rate.version;
              }
            }
          }
          for (const f of rows) {
            if (!mine(f) || !versions.has(f.version) || !transient(f)) {
              continue;
            }
            const repeated = failure?.reason === f.reason;
            f.until = Math.max(f.until, now() + backoff(f.count), repeated ? failure.until ?? 0 : 0);
            f.version = randomUUID();
          }
        }
        for (const f of rows) {
          if (mine(f)) {
            delete f[trialKey(f)];
          }
        }
      });
      return saved && cleared;
    }
    finish.current = () => {
      if (done) {
        return false;
      }
      const rows = read();
      return !broken && !busy && Boolean(checked(rows, true));
    };
    finish.beforeSend = () => {
      if (sent || done) {
        return false;
      }
      const saved = change(rows => {
        const list = checked(rows, true);
        if (!list) {
          return;
        }
        // Persist a fallback deadline before handing off to the transport. A dead
        // PID after dispatch is uncertain delivery, unlike an abandoned reservation.
        if (idleQuota) {
          const [fault] = list;
          const count = Math.min(5, (fault.idleQuota?.count ?? 0) + 1), at = now();
          // Keep the server's count, version and deadline intact for real traffic
          // and for the independent official quota reconciliation path.
          fault.idleQuota = { readingVersion:idleQuota.readingVersion, count, at, nextAt:at + backoff(count) };
        }
        for (const f of list.filter(transient)) {
          f.count++;
          f.until = now() + backoff(f.count);
        }
        sent = true;
      });
      return saved && sent;
    };
    return finish;
  }
  function beginProbe(id, model, { requireModelFault = false, missing = false } = {}) {
    if (missing && (missing !== true || requireModelFault !== true)) return null;
    const attempt = capture(id);
    // A missing-model hold can share a manual lease only with the exact rate
    // version whose own trial produced it. Unrelated or new limits always veto.
    const eligibleMissing = (rows, list, time) => {
      const hold = list.find(missingModel), limits = rows.filter(domainLimit);
      if (!attempt.owner || !hold || limits.length > 1) return false;
      const rate = limits[0];
      if (rate && (rate.id !== id || rate.reason !== 'rate' || rate.version !== hold.trialRate ||
          rate.pendingPid || rate.trial || rate.shared || rate.owner !== attempt.owner)) return false;
      return list.every(f => f.owner === attempt.owner && f.until !== null && f.until <= time &&
        (f === rate || f.model === model && (missingModel(f) || f.reason === 'temporary' || f.reason === 'overload') ||
          f.model === null && f.reason === 'connection'));
    };
    const ready = rows => {
      const list = relevant(rows, id, model);
      if (!same(id, attempt)) return null;
      if (missing) {
        const time = now();
        return eligibleMissing(rows, list, time) && list.every(f => f.leaseUntil <= time && !trialActive(f)) ? list : null;
      }
      if (list.some(f => domainLimit(f) ? !provenLimit(f, attempt.owner) : !matches(f, attempt.owner)) ||
          (list.some(domainLimit) && (!sharedProven(rows) || rows.some(trialActive)))) return null;
      // A user may explicitly verify a renewed login. Never use this exception
      // to test an unproven owner, or to clear an unrelated shared restriction.
      if (list.some(f => f.reason === 'auth')) {
        if (!attempt.owner || !attempt.credential || sharedLimits(rows, true).length ||
            list.some(f => f.owner !== attempt.owner) ||
            digest(credential(id)) !== attempt.credential) return null;
      }
      if (requireModelFault && !list.some(f => f.model === model) &&
          !list.every(f => f.model === null && ['connection', 'auth'].includes(f.reason))) return null;
      return list.length && list.every(f => due(f, now())) && list;
    };
    const initial = ready(read());
    if (!initial) return null;
    const unchanged = (list, versions) => list.length === versions.length && list.every(f => versions.includes(f.version));
    const verifiesAuth = initial.some(f => f.reason === 'auth');
    const guarded = missing || (requireModelFault && verifiesAuth);
    const expected = initial.map(f => f.version);
    let versions;
    if (!change(rows => {
      const list = ready(rows);
      if (!list || !unchanged(list, expected)) return;
      const deadline = now() + minute;
      versions = list.map(f => { f.leaseUntil = deadline; return f.version = randomUUID(); });
      const rate = missing && list.find(f => f.reason === 'rate');
      if (rate) list.find(missingModel).trialRate = rate.version;
    }) || !versions) return null;
    let done = false, sent = false;
    const owns = (rows, list) => {
      const time = now();
      return same(id, attempt) && unchanged(list, versions) && (!missing || eligibleMissing(rows, list, time)) &&
        (!verifiesAuth || (!sharedLimits(rows, true).length && digest(credential(id)) === attempt.credential)) &&
        list.every(f => f.leaseUntil > time && (f.reason !== 'auth' || due({ ...f, leaseUntil: 0 }, time)));
    };
    const finish = (failure, success, catalogRateHeaders) => {
      if (done) return;
      done = true;
      let cleared = false;
      const saved = change(rows => {
        const list = relevant(rows, id, model);
        if (missing && !sent && catalogRateHeaders && owns(rows, list)) {
          // A throttled local catalog is not evidence of a generation quota
          // failure. Delay only the manual retest; keep the original hold.
          const time = now(), hold = list.find(missingModel);
          const { until } = failureOf(429, null, catalogRateHeaders, time);
          hold.until = Math.max(hold.until, until ?? time + minute);
        } else if (failure) {
          // An expired probe may now overlap a real trial on these very rows.
          if (domainLimit(failure) || owns(rows, list)) {
            record(rows, id, model, failure, null, attempt);
          }
        } else if (success && (!guarded || sent) && owns(rows, list)) {
          for (const f of list) rows.splice(rows.indexOf(f), 1);
          cleared = true;
        }
        for (const f of rows) if (versions.includes(f.version)) f.leaseUntil = 0;
      });
      return saved && cleared;
    };
    if (guarded) {
      finish.current = () => {
        if (done) return false;
        const rows = read();
        return owns(rows, relevant(rows, id, model));
      };
      finish.beforeSend = () => {
        if (done || sent) return false;
        const saved = change(rows => { sent = owns(rows, relevant(rows, id, model)); });
        return saved && sent;
      };
    }
    return finish;
  }
  function quotaScope(scopeQuota) {
    let held;
    return function accountOnly(f) {
      if (!scopeQuota || !availability || f.reason !== 'quota' || f.count !== 1 ||
          !f.owner || f.shared || f.pendingPid || f.trial || f.leaseUntil > now() || identity(f.id) !== f.owner) return false;
      try { held ??= availability.snapshot(); }
      catch { held = new Map(); } // Missing proof must retain the domain gate.
      return held.get(f.id)?.get(f.owner) === true;
    };
  }
  function readSnapshot({ scopeQuota = false } = {}) {
    const accountOnly = quotaScope(scopeQuota);
    const rows = read(), limits = rows.filter(domainLimit);
    const rate = limits.length === 1 && limits[0].reason === 'rate' && !limits[0].pendingPid &&
      !limits[0].shared && !limits[0].trial ? limits[0] : null;
    const faults = rows.filter(f => {
      const owner = identity(f.id);
      return domainLimit(f) || !owner || matches(f, owner);
    }).map(f => ({ id: f.id, model: f.model, reason: f.reason, message: faultLabel(f), since: f.since,
      until: f.until, ...recoveryEvidence(f, now()), alternate: f.alternate, outcome: f.outcome,
      ...(accountOnly(f) && { accountOnly: true }),
      ...(f.owner && { owner: f.owner }), ...(f.shared && { shared: true }),
      ...(missingModel(f) && f.owner === identity(f.id) && { recoverable: true,
        ...(rate && rate.id === f.id && f.owner === rate.owner && f.trialRate === rate.version && { pairedRate:true }) }),
      ...(f.reason === 'quality' && { version: f.version }) }));
    return { faults, storageOK: !broken && !busy };
  }
  // Convenience snapshots leave the private routing identity inside the ledger.
  const snapshot = () => readSnapshot().faults.map(({ owner, ...fault }) => fault);

  // A confirmed, non-shared quota row is normally retained for auditing. At
  // removal time its identity is about to disappear: retire only the version
  // already matched to a later, complete positive official reading. Never
  // retire a rate, a new version, an active lease, or a shared billing hold.
  function settleConfirmedQuota(id) {
    if (!store || broken || !validId(id)) return false;
    const owner = identity(id);
    if (!owner) return true;
    try {
      const eligible = f => f.id === id && f.owner === owner && f.reason === 'quota' &&
        f.count === 1 && !f.shared && !f.pendingPid && !f.trial && !f.leaseUntil;
      const candidates = validate(store.read({ create: false })).filter(eligible);
      if (!candidates.length) return true;
      const versions = new Set(candidates.map(f => f.version));
      if (availability.snapshot().get(id)?.get(owner) !== false) return true;
      store.change(rows => {
        validate(rows);
        // A racing quota publication remains a veto; never poison a good
        // health store merely because the optional proof is temporarily busy.
        try {
          const confirmed = availability.confirmedFaults(identity);
          if (availability.snapshot().get(id)?.get(owner) !== false) return rows;
          return rows.filter(f => !(eligible(f) && versions.has(f.version) && confirmed(f)));
        } catch { return rows; }
      });
      return true;
    } catch { return false; }
  }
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
      for (const f of list) causes.add(faultLabel(f));
      // A manual-only deadline is not a Retry-After promise to business callers.
      earliest = Math.min(earliest, Math.max(...list.map(f => missingModel(f) ? Infinity : f.until ?? Infinity)));
    }
    const wait = !broken && Number.isFinite(earliest) && earliest > now() ? Math.ceil((earliest - now()) / 1000) : null;
    return { wait, message: broken ? '健康状态存储不可用，已停止路由。' : '当前没有可用账号。' + ([...causes].join('、') || '请检查账号是否已启用并运行') };
  }
  return { acquire, allowed, beginLimit, beginTrial, beginTransientTrial, beginOverloadTrial,
    idleQuotaCandidate, beginIdleQuotaTrial,
    migrationTrial, trialAccounts, beginProbe, unavailable, snapshot, readSnapshot, releaseQuality, settleConfirmedQuota,
    sharedProven: () => { const rows = read(); return !broken && !busy && sharedProven(rows); },
    capture,
    recordFailure: (id, model, failure, attempt = capture(id)) =>
      canRecord(id, failure, attempt) && change(rows => record(rows, id, model, failure, null, attempt)),
    storageOK: () => { read(); return !broken && !busy; },
    quarantine: (id, model, attempt = capture(id)) => modelId(model) && same(id, attempt) && change(rows => {
      const list = relevant(rows, id, model);
      if (!list.length || (list.some(missingModel) && !list.some(f => f.reason === 'quality'))) {
        record(rows, id, model, { reason: 'quality' }, null, attempt);
      }
    }),
  };
}
