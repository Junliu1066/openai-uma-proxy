import { privateAccess } from './private-access.mjs';
import { teamFastBody } from './team-fast.mjs';
import { parseRequest, clientKey, respond, upstreamHeaders, digest } from './request-context.mjs';
import { requestTelemetry } from './request-telemetry.mjs';
import { createAccountSelector, validPort } from './account-selector.mjs';
import { keepStreamAlive, retryWindow, transportHints } from './stream-continuity.mjs';
import { taskBindings } from './task-bindings.mjs';
import { quotaAvailability } from './quota-availability.mjs';
import { tagPolicy } from './tags.mjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, lstatSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogRevision, readAccounts, validId } from './account-catalog.mjs';
import { routingIdentity } from './account-identity.mjs';
import { observeBody, isResponsesSse } from './observe.mjs';
import { createHealth, failureOf } from './health.mjs';
import { readRejection, retryVeto } from './delivery.mjs';
import { createPolicy } from './policy.mjs';
import { createQualityProbe, createQualityMonitor } from './quality.mjs';
import { startRecovery } from './recovery.mjs';
import { blocksDomain, isLimit } from './fault-policy.mjs';
import { recoveryBudget } from './recovery-budget.mjs';

const rootDir = fileURLToPath(new URL('../.pool-state', import.meta.url));
const keyPattern = /^[a-f0-9]{64}$/;
const errorBodyLimit = 64 * 1024;
const failureLimit = 3;
const budgetReason = ({ code, message }) => ({
  local_rpm_limit: '本地每分钟请求数（RPM）预算不足',
  local_tpm_limit: '本地每分钟令牌数（TPM）预算不足',
})[code] ?? message; // Only the local policy module supplies these messages.

// Read only a bounded prefix before deciding whether a rejected request can be retried.
// For longer errors the caller forwards the prefix followed by the unread stream.
async function readErrorBody(incoming) {
  const chunks = [];
  let size = 0;
  for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > errorBodyLimit) break;
  }
  return Buffer.concat(chunks, size);
}

function privateDir(path) {
  const s = lstatSync(path);
  if (!s.isDirectory() || !privateAccess(path,s,0o700,0o777)) throw new Error('账号目录权限无效');
}

export function readBackendKey(root, id) {
  if (!validId(id)) throw new Error('无效账号别名');
  privateDir(root);
  privateDir(join(root, 'accounts'));
  privateDir(join(root, 'accounts', id));
  const fd = openSync(join(root, 'accounts', id, 'client.key'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || !privateAccess(join(root,'accounts',id,'client.key'),s,0o600,0o777) || s.size > 65) throw new Error('账号密钥文件无效');
    const key = readFileSync(fd, 'utf8').trim();
    if (!keyPattern.test(key)) throw new Error('账号密钥格式无效');
    return key;
  } finally { closeSync(fd); }
}

export { clientKey };
export { inspectResponsesSse, isResponsesSse } from './observe.mjs';
const moveProof = (task,account,owner,model) => task && account && owner && model &&
  digest(task,'pending-move',JSON.stringify([account,owner,model]));

function qualityFromEnv() {
  try { return JSON.parse(process.env.UMA_QUALITY_CONFIG ?? 'null'); } catch { return null; }
}

export function gateway({
  root = rootDir, accounts = () => readAccounts(root), backendKey = id => readBackendKey(root, id),
  authorizeKey, connectExecutor, poolAuthorize, poolAvailable = () => true, allowFailover = () => false,
  isBenchmark = () => false, onFailover = () => {}, onResult = () => {}, observeUsage = false, onRequest,
  heartbeatMs = Number(process.env.UMA_SSE_HEARTBEAT_MS ?? 15_000),
  upstreamIdleTimeoutMs = Number(process.env.UMA_UPSTREAM_IDLE_TIMEOUT_MS ?? 300_000),
  responseHeaderTimeoutMs = 120_000, trialIdleTimeoutMs = 300_000,
  rateRetryMaxWaitMs = 10_000, rateRetryMarginMs = 50,
  now = Date.now, health = createHealth({ root, now }),
  identity = id => routingIdentity(root, id), policy = createPolicy({ root, now }),
  quotaHint = () => null, quotaForecast = () => null, persistBindings = false,
  recoveryConfig = process.env.UMA_RECOVERY_CONFIG, residentRecovery, modelRecovery,
  qualityConfig = qualityFromEnv(),
} = {}) {
  if (!Number.isSafeInteger(upstreamIdleTimeoutMs) || upstreamIdleTimeoutMs < 1 || upstreamIdleTimeoutMs > 0x7fffffff) {
    throw new Error('UMA_UPSTREAM_IDLE_TIMEOUT_MS 必须是 1 到 2147483647 之间的整数');
  }
  const transport = transportHints(now);
  const maxConcurrent = Number(process.env.UMA_ACCOUNT_MAX_CONCURRENT ?? 2);
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new Error('UMA_ACCOUNT_MAX_CONCURRENT 必须是正整数');
  const activeCounts = new Map();
  const full = id => (activeCounts.get(id) ?? 0) >= (policy.stateOf(id) === 'observe' ? 1 : maxConcurrent);
  function occupy(id) {
    const freeSlot = policy.observationSlot(id);
    if (!freeSlot) return null;
    activeCounts.set(id, (activeCounts.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return false;
      released = true;
      freeSlot();
      const remaining = activeCounts.get(id) - 1;
      if (remaining) activeCounts.set(id, remaining);
      else activeCounts.delete(id);
      return true;
    };
  }
  const availability = persistBindings ? quotaAvailability(root) : null;
  function headroom(row, view, owner) {
    const saved = view?.blocked.get(row.id)?.get(owner ?? identity(row.id));
    if (saved === true) return 0;
    try {
      const hint = quotaHint(row, view);
      if (saved === false && hint === 0) return null; // Another process confirmed recovery.
      if (Number.isFinite(hint) && hint >= 0 && hint <= 100) return hint;
    } catch { /* Optional, read-only metadata. */ }
    return null;
  }
  function quotaBlocked(row, owner) {
    return headroom(row, availability?.view(), owner) === 0;
  }
  // One upstream quota domain. New keys, accounts and session IDs do not reset it.
  const pendingRates = new Set();
  // Only the health ledger knows whether a hold covers one unmerged fault.
  function domainFaults() {
    const {storageOK, faults} = health.readSnapshot({ scopeQuota: persistBindings });
    if (storageOK !== true) return null;
    return faults.filter(blocksDomain);
  }
  const tags = tagPolicy(root, now);
  function probeRestriction(id) {
    const row = accounts().find(candidate => candidate.id === id);
    if (!row?.enabled || !validPort(row.port) || !poolAvailable(row)) return { message: '账号实例不符合入池条件' };
    if (!policy.permits(id, 'probe')) return { message: '账号策略不允许复测' };
    try {
      const limit = tags.snapshot().restriction(id);
      if (limit) return limit;
    } catch { return { message: '标签状态不可读' }; }
    const owner = identity(id);
    if (!owner) return { message: '当前账号身份无法确认' };
    try { return quotaBlocked(row, owner) ? { message: '当前账号额度暂停' } : null; }
    catch { return { message: '额度状态不可读' }; }
  }
  function domainProbeRestriction(id, faults = domainFaults(), preview = false) {
    if (!faults) return { message: '网关健康状态不可读' };
    if (pendingRates.size || faults.some(f => f.pending)) return { message: '网关正在确认上游限流' };
    if (!faults.length) return null;
    if (faults.some(f => f.reason === 'quota' && f.shared)) {
      return { message: '共享额度受限，请先核实上游额度或账单' };
    }
    const until = faults.every(f => Number.isFinite(f.until)) ? Math.max(...faults.map(f => f.until)) : null;
    if (until === null || until > now()) return { message: '上游限流或额度暂停仍有效', until };
    // A preview precedes lease acquisition; sending requires the live lease.
    if (!health.sharedProven() || !faults.some(f => f.id === id && (preview || f.probing))) return { message: '共享限流尚未确认恢复' };
    return null;
  }
  // A private, explicitly enabled recovery budget is separate from the opt-in
  // quality monitor. Neither a manual action nor an environment parse error can
  // implicitly enable the resident scheduler.
  const idleBudget = residentRecovery && recoveryConfig === undefined && persistBindings
    ? recoveryBudget(root, now) : null;
  function idleEligible(id) {
    return policy.permits(id, 'pool') && !activeCounts.has(id) && !pendingRates.size &&
      !probeRestriction(id);
  }
  // An unmatched quota deadline can outlive the exhausted sample. Ask the
  // normal reader for fresh evidence; never use the display value as a release.
  function requestReading(id, owner) {
    const row = accounts().find(r => r.id === id && r.enabled);
    if (row && owner && owner === identity(id) && poolAvailable(row)) quotaForecast(row, availability.view());
  }
  function reserveProbe({ id, path, body, onDenied, leaseCurrent }, mode = 'scheduled') {
    // Report this reservation's decision; do not sample mutable gates again.
    const deny = (message, until) => {
      onDenied?.(message, Number.isFinite(until) ? Math.ceil((until - now()) / 1000) : 0);
      return null;
    };
    const domain = domainProbeRestriction(id);
    if (domain) {
      return deny(domain.message, domain.until);
    }
    if (mode === 'scheduled' && !policy.probeBudget) {
      return deny('未配置自动复测预算');
    }
    if (mode === 'idle' && (!idleBudget || !idleEligible(id) || !leaseCurrent?.())) {
      return deny('当前不允许空闲复测');
    }
    const restriction = probeRestriction(id);
    if (restriction) {
      return deny(restriction.message, restriction.until);
    }
    if (full(id)) {
      return deny('账号并发已满');
    }
    const release = occupy(id);
    if (!release) {
      return deny('未能取得账号观察槽位');
    }
    try {
      const denial = policy.spend({ id, path, body });
      if (denial) {
        release();
        return deny(budgetReason(denial), now() + denial.retryAfter * 1000);
      }
      if (mode === 'idle' && (!leaseCurrent() || !idleBudget.reserve())) {
        release();
        return deny('自动复测未启用或预算已用完');
      }
      if (!tags.snapshot().charge(id)) {
        release();
        return deny('标签已暂停或当前时段次数已用完');
      }
    } catch {
      release();
      return deny('无法登记本次预算或标签用量');
    }
    return release;
  }
  function reserve(id, model, generate, trial, expected, trialOwner, canTry) {
    if (generate && full(id)) {
      return null;
    }
    let finish = trial ? health.beginTrial(id, model, expected, { scopeQuota: persistBindings })
      : health.acquire(id, model, generate);
    if (!finish && !trial && generate && trialOwner && (!canTry || canTry())) {
      finish = health.beginTransientTrial(id, model, trialOwner, { scopeQuota: persistBindings });
    }
    if (!finish || !generate) {
      return finish;
    }
    const release = occupy(id);
    if (!release) {
      finish(null, false);
      return null;
    }
    const end = (...args) => {
      if (release()) {
        return finish(...args);
      }
    };
    if (finish.beforeSend) {
      // Only a domain trial can dispatch while its own shared gate is present.
      end.beforeSend = () => !pendingRates.size && (trial || domainFaults()?.length === 0) &&
        finish.beforeSend();
    }
    return end;
  }
  let activeAccount;
  const bindings = taskBindings(persistBindings ? root : null);
  // Only a verified task can share failures across requests. Anonymous calls
  // keep their own count. Include the owner so replacing an account starts fresh.
  const streaks = new Map();
  const rateWindows = new Map();
  function waiting(id, model) {
    const key = JSON.stringify([id, model]);
    const until = rateWindows.get(key);
    if (until > now()) return Math.ceil((until - now()) / 1000);
    rateWindows.delete(key);
    return 0;
  }
  const nextPoolAccount = createAccountSelector({ accounts, poolAvailable, policy, tags, availability, headroom,
    quotaForecast, identity, backendKey, waiting, reserve, allowFailover, transport, getActive: () => activeAccount });

  const server = createServer(async (req, res) => {
    const at = Date.now(), start = performance.now();
    const input = await parseRequest(req, res, { authorizeKey, poolAuthorize, connectExecutor, accounts, backendKey });
    if (!input || res.destroyed) return;
    const { path, upstreamPath, generate, messages, images, responses, protocol, auth, id, pooled,
      scope, headers, messageRefs, messageToolKey, route, body, model } = input;
    function messageOwnerIssue() {
      for (const ref of messageRefs) {
        const issue = identityIssue(bindings.get('link',ref),id);
        if (issue) return issue;
      }
    }
    let task = route.session, routeReason = pooled ? null : 'fixed';
    // A recovery branch has its own task. Membership is per (session, branch),
    // not a mutable "latest branch" pointer: concurrent tabs cannot evict each other.
    const branchKey = branch => digest(scope,'chat-session-branch',route.session + ':' + branch);
    let recoveryTask;
    const pinned = Boolean(route.pinned || route.links?.toolContinuation);
    const exhausted = new Set();
    const anonymous = new Map();
    const outcomes = [];
    let waitForSlot = false, slotChecks = 0;
    function streakKey(account, owner) {
      return JSON.stringify([task, account, owner]);
    }
    function failures(account, owner) {
      return (task ? streaks : anonymous).get(streakKey(account, owner)) ?? 0;
    }
    function failed(account, owner) {
      const counts = task ? streaks : anonymous;
      const key = streakKey(account, owner);
      const count = failures(account, owner) + 1;
      counts.delete(key);
      counts.set(key, count);
      if (counts.size > 4096) counts.delete(counts.keys().next().value);
      return count;
    }
    function clearFailures(account, owner) {
      (task ? streaks : anonymous).delete(streakKey(account, owner));
    }
    let currentId, currentOwner, inspector, retried = false, upstreamError = null;
    let legacyInspector = false, commitChat;
    const emitRequest = requestTelemetry(onRequest, { at, start, auth, model, protocol, generate, route }, () => ({
      account: currentId, owner: currentOwner, state: inspector?.state, retried, task, routeReason,
    }));
    let destination, preferred, requiredOwner, trial, sharedFaults, retryTarget;
    function deny(status, code, message) {
      emitRequest(code);
      respond(res, status, code, message);
    }
    function rejectDomain() {
      if (!sharedFaults) return deny(503, 'health_store_unavailable', '健康状态暂不可读；请求没有转发。');
      const wait = retryWindow(sharedFaults, null, now());
      if (wait) res.setHeader('retry-after', wait);
      return deny(429, 'upstream_domain_limit', '上游限流或额度尚未确认恢复，网关不会换号重试。');
    }
    function sharedLimitBlocks() {
      sharedFaults = domainFaults();
      // A shared gate runs before candidate selection, which normally schedules
      // quota refreshes. Keep the affected account's official reading current.
      for (const fault of sharedFaults ?? []) {
        if (fault.reason !== 'quota' || fault.pending) continue;
        const row = accounts().find(candidate => candidate.id === fault.id && candidate.enabled);
        if (row) quotaForecast(row);
      }
      trial = undefined;
      if (sharedFaults?.length && !pendingRates.size) {
        const eligible = health.trialAccounts({ scopeQuota: persistBindings });
        if (retryTarget) {
          if (eligible.has(retryTarget.id) && identity(retryTarget.id) === retryTarget.owner)
            trial = new Set([retryTarget.id]);
        } else if (eligible.size) trial = eligible;
      }
      if (trial) return false;
      if (!sharedFaults || sharedFaults.length || pendingRates.size) { rejectDomain(); return true; }
      // Another request already consumed this trial. Never fall back to ordinary selection.
      if (retryTarget) { deny(429, 'rate_limited'); return true; }
      return false;
    }
    function identityIssue(binding, fixedId) {
      if (!binding) return 'owner_missing';
      if (!binding.owner) return binding.task === '' && binding.account === '' ? 'owner_ambiguous' : 'owner_legacy';
      if (fixedId && binding.account !== fixedId) return 'owner_changed';
      const live = identity(binding.account);
      if (!live) return 'owner_unavailable';
      return live === binding.owner ? null : 'owner_changed';
    }
    function rejectOwner(reason) {
      routeReason = reason;
      const temporary = reason === 'owner_unavailable';
      const code = temporary ? 'identity_unavailable' : 'unknown_response_owner';
      emitRequest(code);
      if (temporary) {
        respond(res,503,code,'账号身份暂不可读，请稍后重试。');
      } else {
        res.setHeader('x-should-retry','false');
        const cause = reason === 'owner_legacy' ? '旧记录没有保存原账号身份' : '无法确认续接所属账号';
        respond(res,409,code,`${cause}，重试同一请求不能恢复。请新建会话，用普通文本写明目标、已确认结果和剩余工作；不要重发工具调用或结果。`);
      }
      return false;
    }
    function resolveBinding(fixedId) {
      const parent = bindings.get('response',route.parent);
      const parentIssue = route.parent && identityIssue(parent,fixedId);
      if (parentIssue) return rejectOwner(parentIssue);
      if (parent?.task && route.explicit && task !== parent.task) {
        routeReason = 'conflict';
        emitRequest('task_conflict');
        res.setHeader('x-should-retry','false');
        respond(res,409,'task_conflict','聊天标识与上一条响应不匹配，请检查会话。');
        return false;
      }
      const history = route.links;
      const tool = history?.hasToolLinks;
      const inspectReply = history && route.singleChoice && (!task || (history.recovery && route.session &&
        identityIssue(bindings.get('task',route.session),fixedId)));
      if (tool || inspectReply) {
        const links = history.owners(bindings) ?? [];
        const known = links.filter(Boolean), first = known[0];
        // Keep existing standalone, fully closed batches usable without affinity;
        // never interpret a partly known batch or remotely stateful tools as new.
        if (tool && (first ? known.length !== links.length : !(history.recovery || history.inlineBatch)))
          return rejectOwner('owner_missing');
        if (known.some(link=>link.account !== first.account || link.task !== first.task || link.owner !== first.owner))
          return rejectOwner('owner_ambiguous');
        if (first) {
          const issue = identityIssue(first,fixedId);
          if (issue && !(issue === 'owner_changed' && history.recovery)) return rejectOwner(issue);
          if (route.explicit && first.task !== route.session) {
            const member = bindings.get('link',branchKey(first.task));
            if (member?.task !== first.task || !member.owner) return rejectOwner('owner_changed');
          }
          // The task must corroborate the link before a new branch is created;
          // a legacy, pruned or conflicting task is not proof of replacement.
          if (issue || history.toolContinuation) {
            const current = bindings.get('task',first.task);
            const currentIssue = identityIssue(current,fixedId);
            if (currentIssue !== issue) return rejectOwner(currentIssue ?? 'owner_changed');
            if (current?.account !== first.account || current.owner !== first.owner || current.task !== first.task)
              return rejectOwner('owner_changed');
          }
          if (issue) task = recoveryTask ??= randomBytes(32).toString('hex');
          else {
            task = history.resolve(bindings);
            if (!task) return rejectOwner('owner_missing');
          }
        } else if (history.recovery && route.session) {
          // Fresh credential namespaces have no inbound link. An existing session
          // with a verifiably replaced owner needs an independent task as well.
          const old = bindings.get('task',route.session);
          if (old && identityIssue(old,fixedId) === 'owner_changed') task = recoveryTask ??= randomBytes(32).toString('hex');
        }
      }
      if (parent?.task) task = parent.task;
      const current = bindings.get('task',task);
      if (!parent && (current || route.opaque)) {
        const issue = identityIssue(current,fixedId);
        if (issue) return rejectOwner(issue);
      }
      preferred = parent?.account ?? current?.account;
      requiredOwner = parent?.owner ?? current?.owner;
      return true;
    }
    function quotaStorageError() {
      routeReason = 'storage';
      emitRequest('quota_state_unavailable');
      return respond(res, 503, 'quota_state_unavailable', '无法读取本机额度状态，请稍后重试。');
    }
    function noPoolDestination() {
      if (trial) return rejectDomain();
      if (preferred && route.pinned) routeReason = 'pinned';
      const candidates = accounts().filter(row => row.enabled && poolAvailable(row) && (!pinned || !preferred || row.id === preferred));
      const rules = tags.snapshot();
      const eligible = candidates.filter(row => rules.allows(row.id));
      if (candidates.length && !eligible.length) {
        return deny(503, 'tag_unavailable', '候选账号均受标签限制。请检查暂停设置、每日上限或小量测试时段。');
      }
      if (generate && eligible.length && eligible.every(row => quotaBlocked(row, identity(row.id)))) {
        routeReason = 'empty';
        return deny(429,'quota_exhausted','候选账号额度已耗尽，等待官方刷新确认恢复。');
      }
      const detail = health.unavailable(eligible.map(row => row.id), model);
      if (detail.wait !== null) res.setHeader('retry-after', detail.wait);
      const message = detail.wait && pinned && preferred
        ? `${detail.message}。该任务需要原账号，请在 ${detail.wait} 秒后重试。` : detail.message;
      return deny(503, 'pool_unavailable', message);
    }
    function selectPooled() {
      if (poolAuthorize(auth) !== true) return respond(res, 401, 'invalid_key');
      if (generate && sharedLimitBlocks()) return;
      if (!resolveBinding()) return;
      const proof = trial && preferred && !pinned && moveProof(task,preferred,requiredOwner,model);
      const migrating = proof && health.migrationTrial(proof,model);
      if (trial && preferred && !trial.has(preferred)) {
        if (!migrating || !trial.has(migrating.id) || (retryTarget && retryTarget.version !== migrating.version)) return rejectDomain();
        retryTarget = migrating;
      } else if (retryTarget?.move && retryTarget.move !== proof) return rejectDomain();
      const target = retryTarget?.id ?? preferred;
      const previousRow = preferred && target === preferred && accounts().find(row => row.id === preferred);
      const usable = previousRow?.enabled && poolAvailable(previousRow) && !quotaBlocked(previousRow, requiredOwner);
      const canMove = generate && preferred && !pinned && !trial;
      const previouslyFailed = canMove && failures(preferred, requiredOwner) >= failureLimit;
      if (previouslyFailed) exhausted.add(preferred);
      const delay = generate && usable && !exhausted.has(preferred) && waiting(preferred, model);
      if (delay) {
        res.setHeader('retry-after', String(delay));
        return deny(503,'pool_unavailable','原账号暂时繁忙，请在等待期结束后重试。');
      }
      if (generate && usable && !exhausted.has(preferred) && full(preferred)) {
        if (!canMove || !allowFailover(503, 'busy') || ++slotChecks > failureLimit) {
          routeReason = 'busy';
          res.setHeader('retry-after','1');
          return deny(503,'task_busy','原账号并发已满，请稍后重试。');
        }
        if (failed(preferred, requiredOwner) < failureLimit) {
          waitForSlot = true;
          return;
        }
        exhausted.add(preferred);
      }
      // Anonymous work prefers healthy candidates before offering a trial.
      const tryTransient = generate && !trial && Boolean(task);
      const options = { excluded: exhausted, preferred: target, model, generate, pinned: pinned || Boolean(trial),
        hasTask: Boolean(task), trial, expected: retryTarget, tryTransient, avoidBroken: !images && !retryTarget };
      let selected = nextPoolAccount(options);
      if (!selected && previouslyFailed && usable && !full(preferred)) {
        selected = nextPoolAccount({ preferred, model, generate, pinned: true, hasTask: Boolean(task), tryTransient: true });
        if (selected) exhausted.delete(preferred);
      }
      if (!selected && generate && !trial && !tryTransient) selected = nextPoolAccount({ ...options, tryTransient: true });
      return selected ?? noPoolDestination();
    }
    function selectFixed() {
      if (authorizeKey && authorizeKey(auth, path) !== id) return respond(res, 401, 'invalid_key');
      const row = accounts().find(member => member.id === id);
      if (!row || !row.enabled) return respond(res, 401, 'invalid_key_or_disabled_account');
      if (!validPort(row.port)) return respond(res, 503, 'account_configuration_invalid');
      let key;
      try { key = backendKey(id, row.port); } catch { return respond(res, 503, 'account_not_ready'); }
      if (!authorizeKey && !timingSafeEqual(Buffer.from(auth), Buffer.from(clientKey(id, key)))) return respond(res, 401, 'invalid_key');
      if (scope !== clientKey(id, key)) return respond(res,503,'account_not_ready');
      if (!policy.permits(id, 'fixed')) return respond(res, 403, 'account_not_admitted', '该账号未获本地流量准入。');
      currentId = id;
      if (generate && sharedLimitBlocks()) return;
      const messageIssue = messageOwnerIssue();
      if (messageIssue) return rejectOwner(messageIssue);
      if (!resolveBinding(id)) return;
      if (trial && (!trial.has(id) || !poolAvailable(row))) return rejectDomain();
      const owner = identity(id);
      currentOwner = owner;
      if (generate && quotaBlocked(row, owner)) {
        quotaForecast(row);
        return deny(429, 'quota_exhausted', '账号额度不可用，等待官方刷新确认恢复。');
      }
      const delay = generate && waiting(id, model);
      if (delay) {
        res.setHeader('retry-after', String(delay));
        return deny(503,'account_unavailable','原账号暂时繁忙，请在等待期结束后重试。');
      }
      const settle = reserve(id, model, generate, trial, undefined, owner, () => poolAvailable(row));
      if (settle) return { row, key, settle, owner };
      if (trial) return rejectDomain();
      if (generate && full(id)) return deny(429, 'account_concurrency_limit', '该账号并发已满，请稍后重试。');
      const detail = health.unavailable([id], model);
      if (detail.wait !== null) res.setHeader('retry-after', detail.wait);
      return deny(503, 'account_unavailable', detail.message);
    }
    function selectDestination() {
      // Recheck after consuming the body so revocation applies to pending uploads too.
      destination = pooled ? selectPooled() : selectFixed();
      if (!destination) return false;
      if ((generate && !destination.owner) || (requiredOwner && preferred === destination.row.id && requiredOwner !== destination.owner)) {
        destination.settle(null,false);
        return rejectOwner(destination.owner ? 'owner_changed' : 'owner_unavailable');
      }
      destination.outboundBody = bodyFor(destination);
      const denied = policy.spend({ id: destination.row.id, path, body: destination.outboundBody });
      if (denied) {
        destination.settle(null, false);
        currentId = destination.row.id;
        if (denied.retryAfter) res.setHeader('retry-after', denied.retryAfter);
        emitRequest(denied.code);
        return respond(res, denied.status, denied.code, denied.message);
      }
      if (generate && (pooled || isBenchmark(auth, destination.row.id)) && !chargeTag(destination)) {
        destination.settle(null, false);
        return deny(503, 'tag_unavailable', '标签已暂停、达到上限或计数暂不可用。');
      }
      if (pooled) {
        routeReason = route.parent ? 'parent' : destination.reason;
        if (generate && !route.parent && !preferred) activeAccount = destination.row.id;
      }
      if (generate && !route.links?.toolContinuation && (!route.parent || !bindings.get('task',task))) {
        destination.bindTask = Boolean(task);
        destination.previousBinding = bindings.get('task',task);
      }
      return true;
    }
    try {
      for (;;) {
        waitForSlot = false;
        const selected = (task || route.parent || route.links)
          ? bindings.atomic(selectDestination) : selectDestination();
        if (selected) break;
        if (!waitForSlot) return;
        // Release the binding transaction while waiting. Recheck permissions,
        // ownership and capacity because another request may have finished.
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (res.destroyed) return;
        task = route.session;
        preferred = requiredOwner = trial = undefined;
      }
    } catch (error) {
      destination?.settle?.(null,false);
      if (error.code === 'quota_state_unavailable') return quotaStorageError();
      if (res.headersSent) return;
      routeReason = 'storage';
      emitRequest('binding_unavailable');
      return respond(res,503,'binding_unavailable','无法完成账号选择或保存绑定，请稍后重试。');
    }

    function bodyFor({ row, owner }) {
      return !images && !messages && generate && root && !auth.startsWith('quality.') ? teamFastBody(root, row.id, owner, body) : body;
    }

    function chargeTag(target) {
      try { return tags.snapshot().charge(target.row.id); }
      catch { return false; }
    }
    let active, retryAfter, upstreamStatus, settle, failure;
    const isTrial = () => Boolean(settle?.beforeSend);
    let counted = false, deferCooldown = false;
    let published, healthAttempt, refineLimit, rateVersion;
    function publishLimit(signal) {
      if (!['rate', 'quota'].includes(signal?.reason)) return;
      pendingRates.add(res);
      if (published && published.reason !== signal.reason) {
        // These are separate restrictions. Neither may supersede the other.
        refineLimit?.(published);
        refineLimit = null;
      }
      if (published?.reason === signal.reason) {
        const until = signal.reason === 'quota' && (published.until == null || signal.until == null)
          ? null : Math.max(published.until ?? 0, signal.until ?? 0) || null;
        if (until === published.until && (!signal.shared || published.shared)) return;
        signal = { ...signal, until, shared:published.shared || signal.shared };
      }
      // Keep the provisional row visible to every process through the last
      // frame. Settle once even when a later frame adds a broader scope.
      if (!refineLimit) refineLimit = health.beginLimit(currentId, model, signal, healthAttempt);
      if (refineLimit) published = signal;
    }
    function result(status, fields = {}) {
      if (observeUsage) onResult({ id: currentId, status, path, ...(status === 429 && retryAfter !== undefined && { retryAfter }), ...fields });
      else if (!fields.interrupted) onResult({ id: currentId, status });
    }
    let pendingMove, limitRetryTimer, waitingForRetry = false;
    const attempts = new Map();
    // Without an upstream hint the health store applies its own doubled pause,
    // so read the authoritative window back instead of inventing one here.
    function limitDeadline() {
      if (failure.until > now()) return failure.until;
      const fault = health.snapshot().find(candidate => candidate.id === currentId &&
        (candidate.model === null || candidate.model === model) &&
        (candidate.reason === 'rate' || candidate.reason === 'quota'));
      return fault?.until && fault.until > now() ? fault.until : null;
    }
    function retryAgain(deadline) {
      const wait = deadline - now() + rateRetryMarginMs;
      const row = accounts().find(candidate => candidate.id === currentId);
      return wait >= 0 && wait <= rateRetryMaxWaitMs && (attempts.get(currentId) ?? 0) < 2 &&
        Boolean(row) && poolAvailable(row) && identity(row.id) === currentOwner;
    }
    // A rate limit rejects the request before any generation work starts, so the
    // same account can be tried once more after the stated window without
    // duplicating output. Longer windows are handed back with Retry-After and
    // the next real request performs the single trial instead.
    function retryLimited(status) {
      counted = true;
      const deadline = limitDeadline();
      if (!deadline) return false;
      const key = JSON.stringify([currentId, model]);
      rateWindows.set(key, Math.max(deadline, rateWindows.get(key) ?? 0));
      if (status !== 429 || !rateVersion || !retryAgain(deadline)) {
        res.setHeader('retry-after', String(Math.max(1, Math.ceil((deadline - now()) / 1000))));
        return false;
      }
      retryTarget = { id: currentId, owner: currentOwner, model, version: rateVersion, move:healthAttempt?.move };
      settle(null, false);
      // The rejected attempt has settled. A late socket error must not answer
      // for the next attempt or cause another release during the wait.
      active = undefined;
      waitingForRetry = true;
      result(status, { retried: true });
      pendingRates.delete(res);
      limitRetryTimer = setTimeout(() => {
        limitRetryTimer = undefined;
        if (res.destroyed || res.headersSent) return;
        upstreamStatus = retryAfter = failure = published = rateVersion = undefined;
        counted = deferCooldown = false;
        let selected;
        try {
          destination = undefined;
          selected = (task || route.parent || route.links)
            ? bindings.atomic(selectDestination) : selectDestination();
        } catch (error) {
          destination?.settle(null, false);
          if (error.code === 'quota_state_unavailable') return quotaStorageError();
          if (!res.headersSent && !res.destroyed) deny(503, 'binding_unavailable');
          return;
        }
        if (selected) return forward(destination);
        if (res.headersSent || res.destroyed) return;
        res.setHeader('retry-after', String(Math.max(1, Math.ceil((deadline - now()) / 1000))));
        deny(429, 'rate_limited');
      }, deadline - now() + rateRetryMarginMs);
      limitRetryTimer.unref?.();
      return true;
    }
    function retryRejected(status, expired = false) {
      if (images) return false; // Never replay potentially billable image work.
      if (!generate || isTrial() || !pooled || res.destroyed || res.headersSent || !failure ||
          failure.delivery === 'unknown' || failure.retryForbidden) return false;
      const authRejected = failure.reason === 'auth' && status === 401 && expired;
      // A rate limit stops the request before the upstream starts generating, so
      // waiting for the stated window and trying the same account once cannot
      // duplicate output. It is not failover: the account never changes, because
      // switching accounts would sidestep the limit instead of honoring it.
      const limited = failure.reason === 'rate';
      if (!authRejected && !limited && !failure.replay) return false;
      if (route.hostedTools && status >= 500 && failure.reason !== 'connection') return false;
      if (limited) return retryLimited(status);
      if (!allowFailover(status, failure.reason)) return false;

      const row = accounts().find(candidate => candidate.id === currentId);
      let unavailable;
      try {
        unavailable = !row?.enabled || !poolAvailable(row) || quotaBlocked(row, currentOwner);
      } catch {
        quotaStorageError();
        return true;
      }
      counted = true;
      const count = failed(currentId, currentOwner);
      const deadline = failure.until > now() ? failure.until : null;
      // Only retryLimited writes the same-account wait gate. An explicit
      // deadline on a replay-safe rejection belongs to health instead: it
      // excludes the failed destination, not other work bound to that task.
      const hold = deadline !== null && failure.replay;
      const move = unavailable || authRejected || count >= failureLimit || hold;
      deferCooldown = !move || (unavailable && !authRejected && !hold && count < failureLimit);
      if (move && pinned) return false;
      if (!move && attempts.get(currentId) >= failureLimit) return false;
      if (move) exhausted.add(currentId);

      let next, issue;
      function selectRetry() {
        if (poolAuthorize(auth) !== true || pendingRates.size || domainFaults()?.length !== 0) return false;
        const linked = bindings.get('task', task);
        issue = task && identityIssue(linked);
        if (issue) return false;
        const expected = pendingMove ?? { account: currentId, owner: currentOwner };
        const concurrentMove = linked && (linked.account !== expected.account || linked.owner !== expected.owner);
        if (concurrentMove && (pinned || linked.account === expected.account)) return false;
        let target = move ? undefined : currentId;
        if (concurrentMove) target = linked.account;
        // Release our own slot before reserving the same account again.
        if (!move) settle(null, false);
        next = nextPoolAccount({ excluded: exhausted, preferred: target, model, generate: true, pinned: Boolean(target) });
        if (!next) return false;
        if (!next.owner || (target && next.owner !== (concurrentMove ? linked.owner : currentOwner))) {
          issue = next.owner ? 'owner_changed' : 'owner_unavailable';
          next.settle(null, false);
          return false;
        }
        next.outboundBody = bodyFor(next);
        if (policy.spend({ id: next.row.id, path, body: next.outboundBody }) || !chargeTag(next)) {
          next.settle(null, false);
          return false;
        }
        next.bindTask = Boolean(task && !pinned);
        next.previousBinding = linked;
        return true;
      }
      try {
        if (!(task ? bindings.atomic(selectRetry) : selectRetry())) {
          if (!issue) return false;
          rejectOwner(issue);
          return true;
        }
      } catch (error) {
        next?.settle(null, false);
        if (error.code === 'quota_state_unavailable') { quotaStorageError(); return true; }
        routeReason = 'storage';
        return false;
      }
      const changed = currentId !== next.row.id;
      if (move) {
        const outcome = settle(deferCooldown ? null : failure, false, next.row.id);
        if (outcome) outcomes.push(outcome);
      }
      if (!health.storageOK()) {
        next.settle(null, false);
        return false;
      }
      retried = true;
      result(status, { retried: true });
      if (changed) {
        routeReason = 'retry';
        onFailover({ from: currentId, to: next.row.id, status });
      }
      upstreamStatus = retryAfter = failure = undefined;
      counted = deferCooldown = false;
      active.destroy();
      forward(next);
      return true;
    }

    function saveSuccessfulMove() {
      if (!pendingMove) return;
      try {
        bindings.atomic(() => {
          const actual = bindings.get('task', task);
          if (actual?.account !== pendingMove.account || actual.owner !== pendingMove.owner ||
              identity(currentId) !== currentOwner || identity(actual.account) !== actual.owner) return;
          bindings.put('task', task, task, currentId, currentOwner);
          clearFailures(actual.account, actual.owner);
        });
      } catch {
        console.warn('请求已完成，但未能保存新账号绑定。');
      }
    }

    function forward({ row, key, owner, settle: finishAttempt, bindTask, previousBinding, outboundBody }) {
      settle = finishAttempt;
      currentId = row.id;
      currentOwner = owner;
      pendingMove = undefined;
      function commitDispatch() {
        const live = identity(row.id);
        if ((generate && !live) || owner !== live) return live ? 'owner_changed' : 'owner_unavailable';
        if (bindTask) {
          const actual = bindings.get('task',task);
          if ((actual?.owner !== previousBinding?.owner || actual?.account !== previousBinding?.account) &&
              !(actual?.owner === owner && actual?.account === row.id)) return 'owner_changed';
          // Establish a new task before dispatch, but retain a known owner until
          // the replacement has actually completed the request.
          if (actual && actual.account !== row.id) pendingMove = actual;
          else bindings.put('task',task,task,row.id,owner);
          if (!actual && route.explicit && task === recoveryTask)
            bindings.put('link',branchKey(task),task,row.id,owner);
        }
      }
      try {
        if (generate && quotaBlocked(row, owner)) {
          settle(null, false);
          emitRequest('quota_exhausted');
          return respond(res, 429, 'quota_exhausted', '账号额度已耗尽，等待官方刷新确认恢复。');
        }
        const issue = bindTask ? bindings.atomic(commitDispatch) : commitDispatch();
        if (issue) { settle(null,false); return rejectOwner(issue); }
        if (isTrial() && !messages && !settle.beforeSend()) {
          settle(null, false);
          return respond(res, 503, 'account_unavailable', '试行状态已变化；请求没有转发。');
        }
      } catch (error) {
        settle(null,false);
        if (error.code === 'quota_state_unavailable') return quotaStorageError();
        routeReason = 'storage';
        emitRequest('binding_unavailable');
        return respond(res,503,'binding_unavailable','无法保存任务绑定；请求没有转发。');
      }
      if (waitingForRetry) {
        waitingForRetry = false;
        retried = true;
      }
      attempts.set(row.id, (attempts.get(row.id) ?? 0) + 1);
      healthAttempt = health.capture?.(row.id);
      if (pooled && pendingMove && !pinned && healthAttempt?.owner === owner) {
        healthAttempt = { ...healthAttempt, move:moveProof(task,pendingMove.account,pendingMove.owner,model) };
      }
      const bodyHeaders = outboundBody ? { 'content-type': 'application/json', 'content-length': outboundBody.length } : {};
      let readingLimit;
      function transportFailed() {
        if (active !== upstream || res.destroyed || res.writableEnded) return;
        if (pooled && generate && !images && !isTrial() && !failure && !inspector?.state.completed &&
            (!upstreamStatus || upstreamStatus === 200)) transport.mark(row, owner, model);
      }
      const upstream = request({
        hostname: '127.0.0.1', port: row.port, path: upstreamPath, method: req.method,
        ...(process.platform === 'win32' && !messages && { createConnection: (_options, callback) => {
          if (!connectExecutor) return callback(new Error('执行器归属不可用'));
          connectExecutor(row,callback);
        }}),
        ...(messages && { createConnection: (_options, callback) => {
          connectExecutor(row, (err, socket) => {
            try {
              if (!err && !res.destroyed && !res.headersSent && authorizeKey(auth, path) === id &&
                  identity(id) === owner && !messageOwnerIssue() && backendKey(id,row.port) === key && accounts().some(r => r.id === id && r.port === row.port && r.enabled) &&
                  (!isTrial() || !quotaBlocked(row, owner) && settle.beforeSend())) {
                return callback(null, socket);
              }
            } catch { /* Fail closed after async peer verification. */ }
            socket?.destroy();
            callback(new Error('固定执行器不可用'));
          });
        }}),
        headers: { ...headers, ...bodyHeaders, authorization: `Bearer ${key}` },
      }, async incoming => {
        clearTimeout(headerTimer);
        if (res.destroyed || res.headersSent) return incoming.destroy();
        const safe = upstreamHeaders(incoming.headers, responses);
        retryAfter = safe['retry-after'];
        upstreamStatus = incoming.statusCode;
        const receivedAt = now();
        let errorBody;
        if ([400, 401, 403, 404, 429, 500, 502, 503].includes(upstreamStatus)) {
          failure = failureOf(upstreamStatus, null, incoming.headers, receivedAt);
          if (failure?.reason === 'rate') {
            pendingRates.add(res);
            refineLimit = health.beginLimit(currentId, model, failure, healthAttempt, receivedAt);
            if (refineLimit) published = failure;
          }
          const plain = !incoming.headers['content-encoding'] || incoming.headers['content-encoding'] === 'identity';
          if (plain && !(Number(incoming.headers['content-length']) > errorBodyLimit)) {
            const errorIdleMs = generate ? Math.min(responseHeaderTimeoutMs, isTrial() ? trialIdleTimeoutMs : upstreamIdleTimeoutMs) : responseHeaderTimeoutMs;
            incoming.setTimeout(errorIdleMs, () => incoming.destroy(new Error('Incomplete upstream error')));
            if (upstreamStatus === 429) readingLimit = incoming;
            try {
              errorBody = await readErrorBody(incoming);
            } catch {
              if (active === upstream && !res.destroyed && !res.headersSent) {
                if (readingLimit) {
                  refineLimit?.();
                  refineLimit = null;
                  retryAfter = retryWindow(domainFaults(), failure, receivedAt);
                }
                upstreamError = 'upstream_error';
                if (generate) res.setHeader('x-should-retry','false');
                if (retryAfter !== undefined) res.setHeader('retry-after', retryAfter);
                respond(res, upstreamStatus, upstreamError);
              }
              return;
            } finally { readingLimit = undefined; }
            if (active !== upstream || res.destroyed || res.headersSent) return incoming.destroy();
            if (!incoming.readableEnded) incoming.setTimeout(0);
            if (incoming.readableEnded && errorBody.length <= errorBodyLimit) {
              const payload = readRejection(errorBody);
              failure = failureOf(upstreamStatus, payload, incoming.headers, receivedAt);
              if (refineLimit) {
                rateVersion = refineLimit(failure);
                refineLimit = null;
              } else publishLimit(failure);
              const code = payload?.error?.code ?? payload?.error?.type;
              const expired = ['token_expired', 'invalid_token', 'token_revoked', 'invalid_grant', 'refresh_token_reused'].includes(code);
              if (retryRejected(upstreamStatus, expired)) return;
            }
          }
          // Compressed or oversized bodies pass through without further parsing.
          // Finalize the header limit now so a slow downstream cannot retain a pending writer.
          if (refineLimit) {
            refineLimit();
            refineLimit = null;
          }
        }
        if (generate && failure?.replay && failure.until > receivedAt) {
          // A pinned request or an exhausted pool may have no safe alternate.
          safe['retry-after'] = String(Math.ceil((failure.until - receivedAt) / 1000));
        }
        if (upstreamStatus === 429) {
          retryAfter = retryWindow(domainFaults(), failure, receivedAt);
          if (retryAfter) safe['retry-after'] = retryAfter;
          else { delete safe['retry-after']; res.removeHeader('retry-after'); }
        }
        if (generate && (failure?.delivery === 'unknown' || retryVeto(incoming.headers))) safe['x-should-retry'] = 'false';
        res.writeHead(incoming.statusCode, safe);
        res.flushHeaders();
        incoming.on('error', () => {
          if (active !== upstream || res.destroyed || res.writableEnded) return;
          transportFailed();
          upstreamError ??= 'upstream_error';
          res.destroy();
        });
        legacyInspector = observeUsage && path === '/v1/responses' && isResponsesSse(safe['content-type'], safe['content-encoding']);
        if (generate || legacyInspector) {
          inspector = observeBody(protocol, safe['content-type'], safe['content-encoding'], undefined, payload => {
            if (upstreamStatus >= 300) return;
            const signal = failureOf(upstreamStatus, payload, incoming.headers, now());
            if (['rate', 'quota'].includes(signal?.reason)) { failure = signal; publishLimit(signal); }
            else failure ??= signal;
          }, id => {
            if (!owner || owner !== identity(row.id) || upstreamStatus >= 300 ||
                (pendingMove && !inspector.state.moveCompleted) || (isTrial() && !inspector.state.trialCompleted)) return;
            const key = digest(scope,'response',id);
            try { bindings.rememberResponse(key,task ?? '',row.id,owner); }
            catch { console.warn('无法保存响应归属，依赖此响应的后续请求可能无法继续。'); }
          }, upstreamStatus < 300 && owner && route.singleChoice && route.links
            ? route.links.observe(bindings,task,row.id,id=>{task=id;},owner,
              commit => { commitChat = () => { if (owner === identity(row.id)) commit(); }; })
            : undefined, isTrial() ? { choices: route.choices, model } : undefined,
          messages && upstreamStatus < 300 ? refs => {
            if (!owner || identity(row.id) !== owner) return;
            try { bindings.atomic(() => {
              for (const ref of refs) {
                const k = messageToolKey(ref), old = bindings.get('link',k);
                if (!old) bindings.put('link',k,'',row.id,owner);
                else if (old.owner && (old.owner !== owner || old.account !== row.id)) bindings.markAmbiguousLink(k);
              }
            }); } catch { console.warn('无法保存 Messages 工具归属；后续未知引用将被拒绝。'); }
          } : undefined);
          if (errorBody) inspector.push(errorBody);
          if (incoming.readableEnded) inspector.end();
          else incoming.once('end', () => inspector.end());
          incoming.on('data', chunk => inspector.push(chunk));
        }
        if (incoming.readableEnded) res.end(errorBody);
        else {
          if (errorBody) res.write(errorBody);
          if (generate) {
            const sse = !images && upstreamStatus === 200 && isResponsesSse(safe['content-type'], incoming.headers['content-encoding']);
            keepStreamAlive(incoming, res, sse ? heartbeatMs : 0, isTrial() ? trialIdleTimeoutMs : upstreamIdleTimeoutMs,
              () => { upstreamError = 'upstream_idle_timeout'; });
          }
          incoming.pipe(res);
        }
      });
      active = upstream;
      // Header and body deadlines are independent.
      const headerTimer = setTimeout(() => {
        if (active !== upstream || res.destroyed || res.headersSent) return;
        transportFailed();
        upstreamError = 'upstream_header_timeout';
        active = undefined;
        upstream.destroy();
        if (generate) res.setHeader('x-should-retry','false');
        respond(res, 504, upstreamError);
      }, responseHeaderTimeoutMs);
      upstream.once('close', () => clearTimeout(headerTimer));
      upstream.on('error', error => {
        clearTimeout(headerTimer);
        if (active !== upstream || res.destroyed || res.writableEnded) return;
        // The bounded reader owns the known status, even on a parser/socket error.
        if (readingLimit) return readingLimit.destroy(error);
        if (!res.headersSent && !upstreamStatus && error.code === 'ECONNREFUSED') {
          failure = { reason: 'connection', replay: true };
          if (retryRejected(502)) return;
        }
        transportFailed();
        upstreamError ??= 'upstream_error';
        if (!res.headersSent) {
          if (generate && error.code !== 'ECONNREFUSED') res.setHeader('x-should-retry','false');
          respond(res, 502, 'bound_account_unavailable');
        } else res.destroy();
      });
      upstream.end(outboundBody);
    }
    // A lost connection or a failed stream may already have produced work.
    // Count a confirmed upstream failure once, without replaying this request.
    function countUnreplayedFailure() {
      if (counted || !pooled || !generate || isTrial() || !task) return;
      if (['rate', 'quota', 'model', 'auth'].includes(failure?.reason)) return;
      if (!upstreamStatus && !upstreamError) return;
      const status = upstreamStatus ?? 502;
      const temporary = ['overload', 'temporary', 'connection'].includes(failure?.reason);
      if (!upstreamError && status < 500 && !temporary) return;
      if (!allowFailover(status, failure?.reason ?? 'connection')) return;
      counted = true;
      const count = failed(currentId, currentOwner);
      deferCooldown = failure?.detail !== 'h2_protocol' && count < failureLimit && !(failure?.until > now());
    }
    function finish(normalChatEnd = false) {
      let error = upstreamError;
      if (!error && (res.statusCode < 200 || res.statusCode >= 300)) {
        error = `http_${res.statusCode}`;
        const reason = inspector?.state.error;
        if ([400, 404].includes(res.statusCode) && reason === 'model_not_found') error = reason;
        if (res.statusCode === 401 && reason === 'instance_key_rejected') error = reason;
      }
      const complete = isTrial() ? inspector?.state.trialCompleted
        : (normalChatEnd || inspector?.state.completed === true) && !inspector?.state.unconfirmed &&
          (!pendingMove || !responses || inspector?.state.moveCompleted === true);
      const success = !error && !failure && complete && !inspector.state.error;
      if (!success) countUnreplayedFailure();
      // Trial completion includes all observed model identifiers, not just the trailer.
      const confirmed = settle(published || deferCooldown ? null : failure, success);
      if (success && (!isTrial() || confirmed)) commitChat?.();
      if (success && pooled && generate && (!isTrial() || confirmed)) {
        clearFailures(currentId, currentOwner);
        saveSuccessfulMove();
        if (!pinned && (!activeAccount || activeAccount === (preferred ?? destination.row.id))) activeAccount = currentId;
      }
      outcomes.forEach((outcome, index) => outcome(success && index === outcomes.length - 1));
      const outcomeError = error ?? inspector?.state.error ?? (failure ? 'upstream_error' : null);
      const unknown = generate && (failure?.delivery === 'unknown' || !outcomeError && !complete);
      emitRequest(unknown ? 'completion_unknown' : outcomeError);
      const details = legacyInspector || (observeUsage && messages && inspector) ? inspector.result() : {};
      if (unknown) details.completed = null;
      else if (failure || inspector?.state.error) details.completed = false;
      result(res.statusCode, details);
    }
    let finalized = false;
    function finalize() {
      if (finalized) return;
      finalized = true;
      clearTimeout(limitRetryTimer);
      refineLimit?.(published);
      pendingRates.delete(res);
      active?.destroy();
      if (waitingForRetry) {
        // A cancelled or denied wait has no new physical attempt to settle.
        for (const outcome of outcomes) outcome(false);
        return emitRequest(res.writableFinished ? `http_${res.statusCode}` : 'client_aborted');
      }
      if (res.writableFinished) return finish();
      const state = inspector?.state;
      // A consumer can close after the final model event, before HTTP finishes.
      const ended = responses || messages ? state?.completed && !state.unconfirmed : route.singleChoice && state?.chatFinished;
      if (!isTrial() && ended && res.headersSent && res.statusCode >= 200 && res.statusCode < 300 &&
          !upstreamError && !failure && !state.error) {
        inspector.commitResponse();
        return finish(true);
      }
      if (upstreamError || state?.error) countUnreplayedFailure();
      settle(published || deferCooldown ? null : failure, false);
      for (const outcome of outcomes) outcome(false);
      emitRequest(upstreamError ?? state?.error ?? 'client_aborted');
      result(res.headersSent ? res.statusCode : upstreamStatus ?? 499, { interrupted: true });
    }
    res.once('finish', finalize);
    res.once('close', finalize);
    forward(destination);
  });
  // recoveryLimit is account-wide. Never suppress a different eligible model;
  // the console checks pairedRate separately for each missing model as well.
  function onlyUnpairedMissingModels(faults, id) {
    const models = new Set(faults.filter(f => f.id === id && f.model).map(f => f.model));
    if (!models.size) {
      return false;
    }
    for (const f of faults) {
      if (f.id === id && f.recoverable && !f.pairedRate) models.delete(f.model);
    }
    return models.size === 0;
  }
  // Read-only account gates for both the embedded and resident consoles. No
  // reservation, budget charge, or lease: reserveProbe rechecks at dispatch.
  server.recoveryLimits = ({ faults, storageOK }) => {
    const domain = faults.filter(blocksDomain);
    const targets = new Set(faults.filter(f => f.model || f.reason === 'connection' ||
      (f.reason === 'auth' && f.credentialChanged)).map(f => f.id));
    const limits = [];
    for (const id of targets) {
      let limit;
      try {
        limit = domainProbeRestriction(id, storageOK ? domain : null, true);
        // A domain deadline alone cannot confirm recovery; require a fresh snapshot.
        if (limit) limit = { message: limit.message };
        else if (domain.length && faults.some(f => f.id === id && f.reason === 'auth')) {
          limit = { message: '上游限制尚未确认，暂不能验证授权' };
        } else if (domain.length && onlyUnpairedMissingModels(faults, id)) {
          limit = { message: '缺模与限流不属于同一次试行，请先确认限流已解除' };
        } else if (faults.some(f => f.id === id && f.reason === 'auth' && !f.credentialChanged)) limit = { message: '请先重新授权' };
        else limit = probeRestriction(id) ?? (full(id) ? { message: '账号并发已满' } : null);
      } catch { limit = { message: '无法核实复测条件，请刷新后重试' }; }
      if (limit) limits.push({ id, message: limit.message, until: limit.until ?? null });
    }
    return limits;
  };
  server.reserveProbe = args => reserveProbe(args);
  // Publish upstream limits immediately. Other faults belong to the lease;
  // recording them in the transport as well would bypass its version check.
  const makeProbe = (mode, recovery = false) => createQualityProbe({
    connectExecutor: process.platform === 'win32' ? connectExecutor : undefined,
    // Recovery checks follow the account default; quality comparisons stay neutral.
    recoveryBody: recovery && root ? (id, owner, body) => teamFastBody(root, id, owner, body) : undefined,
    accounts, backendKey, now, capture: health.capture, beginLimit: health.beginLimit,
    reserveProbe: args => reserveProbe(args, mode),
    onLimit: (id, model, failure, attempt) => isLimit(failure) &&
      health.recordFailure(id, model, failure, attempt),
  });
  const probe = makeProbe('scheduled');
  const monitor = createQualityMonitor({ config: qualityConfig, probe: async args => {
    if (pendingRates.size || domainFaults()?.length !== 0 || !health.allowed(args.id,args.model)) return {success:false};
    const settle = health.acquire(args.id, args.model, true, true);
    if (!settle) return {success:false};
    let result;
    try { result = await probe(args); return result; }
    finally { settle(result?.recordedFailure ? null : result?.failure ?? null, false); }
  },
    eligible: (id, model) => !probeRestriction(id) && health.allowed(id, model),
    capture: health.capture, quarantine: (id, model, attempt) => health.quarantine(id, model, attempt), now });
  // A single administrator request needs no scheduled probe budget. All configured
  // account, rate, token, tag and concurrency limits still apply at dispatch.
  const manualProbe = makeProbe('manual', true);
  let recovery;
  server.residentRecovery = Boolean(idleBudget);
  server.recoverModel = (id, model) => recovery.manual(id, model, manualProbe);
  server.on('listening', () => {
    // Never run the existing allow-list scheduler and the resident policy together.
    // An explicit override (including disabled/invalid) wins over the local opt-in.
    const resident = idleBudget && {
      ...residentRecovery, budget: idleBudget, eligible: idleEligible, requestReading,
    };
    recovery = startRecovery({
      health, accounts, available: poolAvailable, modelRecovery, now, resident,
      probe: makeProbe(resident ? 'idle' : 'scheduled', true),
      config: resident || policy.probeBudget ? recoveryConfig : null,
      revision: () => catalogRevision(root), schedule: residentRecovery?.schedule,
    });
    monitor.start();
  });
  server.on('close', () => {
    server.probesStopped = Promise.allSettled([recovery?.stop(), monitor.stop()]);
    bindings.close();
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [op, id, extra] = process.argv.slice(2);
  try {
    if (op === 'key' && id && !extra) {
      if (!readAccounts(rootDir).some(row => row.id === id && row.enabled)) throw new Error('账号未启用');
      console.log(clientKey(id, readBackendKey(rootDir, id)));
    } else if (op === 'serve' && !id) {
      const server = gateway({ persistBindings: true, onResult: ({ id, status }) => console.log(`${id} ${status}`) });
      server.on('error', e => { console.error(`网关无法启动：${e.code ?? '未知错误'}`); process.exitCode = 1; });
      server.listen(18316, '127.0.0.1', () => console.log('Codex 多账号网关： http://127.0.0.1:18316/v1'));
    } else throw new Error('用法：node pool/gateway.mjs serve | key ID');
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
