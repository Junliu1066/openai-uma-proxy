// Independent clocks for local state, history, and individual quota reads. A fetch
// implementation may ignore cancellation, so also stop waiting for its promise.
export async function boundedRead(read, controller, timeout = 30000) {
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
  const stopped = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  try {
    signal.throwIfAborted();
    const result = await Promise.race([read(signal), stopped]);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal.reason?.name === 'TimeoutError') throw new Error('请求超时，请稍后重试。', { cause: error });
    throw error;
  }
}

export function createRefreshChannel({ read, publish, enabled, timeout }) {
  let active;
  function stop() {
    active?.controller.abort();
    active = undefined;
  }
  function refresh(join = false) {
    if (!enabled()) return Promise.resolve(false);
    if (join && active) return active.pending;
    stop();
    const task = active = { controller: new AbortController() };
    task.pending = boundedRead(read, task.controller, timeout).then(value => {
      if (task !== active || !enabled()) return false;
      publish(value);
      return true;
    }).catch(error => {
      if (task !== active || !enabled()) return false;
      throw error;
    }).finally(() => { if (task === active) active = undefined; });
    return task.pending;
  }
  return { refresh, stop };
}

export function sampleTime(row) {
  return Number.isFinite(row?.usageAt) ? row.usageAt : Date.parse(row?.usage?.fetchedAt);
}
function scope(row, login) {
  return JSON.stringify([row.usageScope ?? row.email, row.authorized, row.enabled, login?.phase, login?.attemptId, login?.url]);
}
function fingerprint(row) {
  return JSON.stringify([sampleTime(row), row.usageVersion ?? row.usage]);
}
function older(value, current) {
  const time = sampleTime(value), previous = sampleTime(current);
  return Number.isFinite(previous) && (!Number.isFinite(time) || time < previous);
}

// A slot survives state polls, not a logout, reauthorization or workspace change.
// Versions are opaque. Only compare times; reject replays within one millisecond.
export function createUsageChannel({ read, enabled, changed, timeout, now = Date.now }) {
  const slots = new Map(), pending = new Map(), errors = new Map();
  let revision = 0;
  function cancel(id, owner) {
    const task = pending.get(id);
    if (!task || (owner && task.owner !== owner)) return;
    pending.delete(id);
    task.controller.abort();
  }
  function invalidate(id) {
    cancel(id);
    errors.delete(id);
    slots.delete(id);
  }
  function accept(slot, incoming) {
    const old = slot.row;
    if (sampleTime(old) !== sampleTime(incoming)) slot.retired.clear();
    else if (old.usageVersion && old.usageVersion !== incoming.usageVersion) slot.retired.add(old.usageVersion);
    slot.revision = ++revision;
    errors.delete(old.id);
  }
  function reconcile({ accounts, logins = [] }, started) {
    const ids = new Set(accounts.map(row => row.id));
    for (const id of slots.keys()) if (!ids.has(id)) invalidate(id);
    for (const row of accounts) {
      const { id } = row;
      const identity = scope(row, logins.find(login => login.id === id));
      const slot = slots.get(id);
      if (!slot || slot.identity !== identity) {
        invalidate(id);
        slots.set(id, { identity, row, retired: new Set(), revision: ++revision, due: -Infinity });
        continue;
      }
      const old = slot.row;
      if (old.usage && (!row.usage || older(row, old) || slot.retired.has(row.usageVersion) ||
          (slot.revision > started && !(sampleTime(row) > sampleTime(old))))) {
        for (const key of ['usage', 'usageAt', 'usageVersion']) row[key] = old[key];
      } else if (row.usage && fingerprint(row) !== fingerprint(old)) {
        // A resident sample can win while a manual read is outstanding. Do not
        // immediately send another upstream read when the loser settles.
        if (pending.has(id) || errors.has(id)) slot.due = now() + 300000;
        accept(slot, row);
      }
      slot.row = row;
    }
  }
  function request(id, owner) {
    const slot = slots.get(id);
    if (!enabled() || !slot?.row.authorized) return Promise.resolve(null);
    if (pending.has(id)) return pending.get(id).promise;
    const task = { controller: new AbortController(), owner };
    const started = slot.revision;
    const current = () => enabled() && slots.get(id) === slot && pending.get(id) === task;
    const fail = (message, issue = 'error') => {
      if (!current() || slot.revision !== started) return null;
      errors.set(id, { message, issue });
      slot.due = now() + (issue === 'cooldown' ? 300000 : 30000);
      return { id, error: message };
    };
    pending.set(id, task);
    task.promise = boundedRead(signal => read(id, signal), task.controller, timeout).then(result => {
      if (!current()) return null;
      if (result?.id !== id) return fail('未收到此账号的额度结果，请重试。');
      const row = slot.row;
      if (result.usageScope != null && row.usageScope != null && result.usageScope !== row.usageScope) return null;
      if (result.error) {
        if ((Number.isFinite(result.usageAt) && older(result, row)) || slot.retired.has(result.usageVersion)) return null;
        return fail(result.error, result.issue);
      }
      if (!result.usage) return fail('未收到额度数据，请重试。');
      if (older(result, row) || slot.retired.has(result.usageVersion) ||
          (started !== slot.revision && !(sampleTime(result) > sampleTime(row)))) {
        slot.due = now() + 300000;
        return null;
      }
      accept(slot, result);
      row.usage = result.usage;
      row.usageAt = result.usageAt;
      row.usageVersion = result.usageVersion;
      slot.due = now() + 300000;
      return result;
    }).catch(error => fail(error.message)).finally(() => {
      if (pending.get(id) !== task) return;
      pending.delete(id);
      if (enabled()) changed();
    });
    changed();
    return task.promise;
  }
  return { reconcile, request, invalidate, cancel, pending, errors, revision: () => revision,
    slot: id => slots.get(id), due: id => slots.get(id)?.due <= now(),
    stop() { for (const id of slots.keys()) invalidate(id); } };
}

// Limit fan-out, not the number of accounts reached. A slow account must not
// block the other workers or postpone the next cycle for earlier completions.
export async function refreshBatch(items, read, enabled, concurrency = 4) {
  const queue = items.values();
  async function worker() {
    while (enabled()) {
      const next = queue.next();
      if (next.done) break;
      await read(next.value);
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, worker));
}
