import { join } from 'node:path';
import { routingIdentity } from '../pool/account-identity.mjs';
import { workspaceIssue } from '../pool/workspace-identity.mjs';
import { proxyHandshakeFailed, quotaBindingRequired } from './usage.mjs';
import { quotaInterval, quotaHeadroom } from './quota-headroom.mjs';
import { createResetRefresh } from './quota-reset.mjs';

// One publication order for manual and background reads. Resolution order and
// wall-clock milliseconds alone cannot identify the newest sample.
export function createQuotaReader({root, checkAuthorized, readQuota, now, event, getHistory, generations, availability}) {
  const cache = new Map(), sampling = new Map(), tickets = new Map();
  let closed = false;
  function localUsage(id, owner) {
    const entry = cache.get(id);
    return entry?.owner === owner ? entry : undefined;
  }
  function currentUsage(id, owner = routingIdentity(root, id), view) {
    const local = localUsage(id,owner);
    if (!owner || !availability?.view) return local;
    if (view === undefined) {
      try { view = availability.view(); }
      catch { return undefined; } // Unreadable state is not a positive hint.
    }
    const shared = view?.samples?.get(id)?.get(owner);
    if (!shared) return undefined;
    // Only the originating process knows its own generation count and email.
    // Never adopt an external publication as a locally successful action.
    if (local?.version === shared.version || local?.at > shared.at) return local;
    return shared;
  }
  function invalidate(id) {
    tickets.delete(id);
    sampling.get(id)?.controller?.abort();
    sampling.delete(id);
    cache.delete(id);
  }
  function stop() {
    closed = true;
    tickets.clear();
    for (const sample of sampling.values()) sample.controller?.abort();
    sampling.clear();
  }
  function refresh(row, time, entry) {
    const sample = sampling.get(row.id);
    // A full manual read already supplies the forecast. Do not issue a newer
    // background ticket while it is checking credentials or waiting on I/O.
    if (closed || tickets.has(row.id) || sample?.controller || time - (sample?.at ?? -Infinity) < quotaInterval ||
        time - (entry?.at ?? -Infinity) < quotaInterval) return;
    void startSample(row, time);
  }
  const refreshResetQuotas = createResetRefresh({
    root, availability, now, event, start: startSample,
    busy: id => closed || tickets.has(id) || sampling.get(id)?.controller,
  });
  function startSample(row, time, reset) {
    const next = {at:time, controller:new AbortController()};
    sampling.set(row.id, next);
    return usage(row, next.controller.signal, false, reset)
      .catch(() => {
        if (!closed) {
          event('usage', { id:row.id, outcome:'failed' });
        }
      })
      .finally(() => { next.controller = null; });
  }
  async function usage(row, signal, canRecheck = true, reset) {
    const {id} = row;
    const owner = routingIdentity(root,id);
    if (reset && owner !== reset.owner) {
      return;
    }
    const issue = workspaceIssue(join(root,'accounts',id));
    if (issue) return {id, usage:null, error:issue, issue:'expired'};
    const fallback = () => owner && localUsage(id,owner) && owner === routingIdentity(root,id)
      ? currentUsage(id,owner)?.value ?? null : null;
    if (!row.environment) return {id, usage:fallback(), error:quotaBindingRequired};
    const stale = () => ({id, usage:fallback(), error:'读取已过期，请使用最新额度或刷新。', issue:'error'});
    if (closed || signal?.aborted || (signal && !row.enabled)) return stale();
    // Reserve the generation before the first await: a delayed credential check
    // must not re-enter after invalidation or displace a newer read.
    let epoch = tickets.get(id);
    if (!epoch || epoch.owner !== owner) {
      epoch = { owner, issued:0, published:0, pending:0 };
      tickets.set(id, epoch);
    }
    const ticket = ++epoch.issued;
    epoch.pending++;
    const sameIdentity = () => !closed && !signal?.aborted && tickets.get(id) === epoch &&
      owner === routingIdentity(root,id);
    const live = () => sameIdentity() && (!reset || (ticket === epoch.issued &&
      reset.isCurrent(row) && availability.ownsReset(id, owner, reset.retryAt)));
    const current = () => live() && ticket > epoch.published;
    // The resident process can publish while the page waits for upstream.
    // Start an independent measurement after the hold, never replay the old one.
    const recheck = async () => {
      if (signal || !canRecheck || !owner) return stale();
      await new Promise(resolve => setTimeout(resolve, 25));
      if (!current() || ticket !== epoch.issued) return stale();
      return usage(row, undefined, false);
    };
    let permit;
    try {
      const authorized = await checkAuthorized(id, signal);
      if (!current() || ticket !== epoch.issued) return stale();
      if (!authorized) return {id, usage:null, error:'未找到可用的本地授权凭据，请先授权。'};
      const started = now();
      if (owner && availability?.readPermit) {
        try {
          permit = availability.readPermit(id, owner, started);
        } catch {
          event('quota-state-read-failed', {id});
          return {id, usage:fallback(), error:'无法核对额度等待时间，请稍后刷新。', issue:'error'};
        }
        if (permit.waiting || (signal && !reset && permit.resetReserved)) {
          return {id, usage:fallback(), error:'上游要求稍后再读取额度。', issue:'cooldown'};
        }
      }
      const value = await readQuota(root, id, {usageOnly:Boolean(signal), signal, now});
      if (!live()) return stale();
      const last = currentUsage(id, owner), at = now();
      const left = quotaHeadroom({value,at},at);
      if (left === null) throw Object.assign(new Error('empty reading'), {code:'parse'});
      if (ticket <= epoch.published) {
        // Keep the newer sample and its history. A conflicting exhausted
        // observation is a separate admission hold until an independent read.
        if (left === 0 && last && at >= last.at && quotaHeadroom(last,last.at) !== 0) {
          last.pendingLimit = true;
          try { availability?.record(id,owner,value,started,at,undefined,{reading:permit?.reading}); }
          catch { event('quota-state-write-failed',{id}); }
        }
        return stale();
      }
      // Issuing a read does not supersede a useful result. Only a successful
      // publication can do so; an overlapping positive cannot release a hold.
      if (at < started || at < last?.at) return stale();
      if (last && left > 0 && started < last.at && quotaHeadroom(last,last.at) === 0) {
        return await recheck();
      }
      let accepted;
      const publication = {reading:permit?.reading};
      try {
        accepted = availability?.record(id, owner, value, started, at, reset?.retryAt, publication);
      } catch {
        event('quota-state-write-failed', {id});
        return {id, usage:value, error:'额度状态保存失败，请检查本机存储后重新刷新。', issue:'error'};
      }
      // Await before finally releases the ticket, including during the delay.
      if (accepted === false) return await recheck();
      if (accepted && Object.hasOwn(publication,'entry') && !publication.entry) return stale();
      epoch.published = ticket;
      const version = publication.entry?.version;
      const subscription = publication.entry?.value.subscription ?? last?.value.subscription;
      if (!value.subscription && subscription) value.subscription = subscription;
      const previous = last && at - last.at < quotaInterval / 2 ? last.previous
        : last && {at:last.at, value:last.value, requests:last.requests};
      cache.set(id, {owner, at, version, value, previous, requests:generations.get(id)?.count ?? 0});
      if (owner) {
        try { getHistory().recordQuota(id, owner, value, started, at); }
        catch { event('quota-history-write-failed'); }
      }
      return {id, usage:value, error:null, usageAt:at, usageVersion:version};
    } catch (error) {
      // A competing ticket may fail too. Its mere issuance cannot shorten an
      // upstream deadline; the deadline only applies to the original reading.
      if (permit && sameIdentity() && ticket > epoch.published &&
          (error.status === 429 || error.status === 503)) {
        try {
          availability.deferRead(id, owner, permit.reading, error.retryAt, now());
        } catch {
          event('quota-state-write-failed', {id});
        }
      }
      if (!current() || ticket !== epoch.issued) {
        return stale();
      }
      if (error.code === 'workspace_mismatch') {
        invalidate(id);
        return {id, usage:null, error:error.message, issue:'expired'};
      }
      event('usage', {id, outcome:'failed'});
      const reason = error.code === 'network' && error.exitCode === 28 ? '额度更新超时，请稍后刷新。'
        : proxyHandshakeFailed(error) ? '代理已连接，但安全连接建立失败，未能更新额度。'
        : error.code === 'network' ? '当前网络无法连接 OpenAI；请确认本机代理可用后重试。'
        : error.code === 'auth' ? '登录状态可能已失效，请重新授权该账号。'
        : error.code === 'parse' ? '上游返回了无法解析的内容。' : `上游 HTTP ${error.status ?? '错误'}`;
      return {id, usage:fallback(), error:reason,
        issue:error.code === 'auth' ? 'expired' : error.status === 429 ? 'cooldown' : 'error'};
    } finally {
      if (--epoch.pending === 0 && tickets.get(id) === epoch) tickets.delete(id);
    }
  }
  return { currentUsage, refresh, refreshResetQuotas, usage, invalidate, stop };
}
