import { randomUUID } from 'node:crypto';
import { measuredPercent } from './quota-cycles.mjs';
import { decodeSample, encodeSample } from './quota-sample.mjs';
import { healthStore, quotaRetryStore, quotaStore } from './health-store.mjs';
import { validTime } from './retry-time.mjs';

const windows = ['primary', 'secondary'];
export const validReadingVersion = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const validSpan = n => Number.isSafeInteger(n) && n > 0 && n <= 8.64e12;
const validPlan = plan => typeof plan === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(plan);
const validWindow = w => w && windows.includes(w.slot) && (w.seconds === null || validSpan(w.seconds)) &&
  (w.reset === null || Number.isSafeInteger(w.reset)) && (w.plan === null || validPlan(w.plan));

// A column is a display position, not the period's identity. Keep the old
// required array for backwards readers. Unknown legacy slots need full coverage.
function describe(usage, slot) {
  const { windowSeconds, resetAt } = usage[slot];
  return { slot, plan:usage.planType ?? null, seconds:windowSeconds ?? null,
    reset:resetAt == null ? null : Date.parse(resetAt) };
}
function covers(hold, reading, start) {
  if (hold.plan !== null && reading.plan !== hold.plan) return false;
  if (hold.seconds === null ? reading.slot !== hold.slot : reading.seconds !== hold.seconds) return false;
  if (hold.reset === null) return true;
  // Official five-hour and weekly reset timestamps can jitter by two seconds.
  // Match only live windows, never a missing reset or a rollover across start.
  if ((hold.seconds === 18000 || hold.seconds === 604800) && hold.reset > start &&
      reading.reset > start && Math.abs(reading.reset - hold.reset) <= 2000) return true;
  // record() already checks that the new period began by receipt. Only the
  // old period must have ended before this independent request started.
  return reading.reset === hold.reset || (start >= hold.reset && reading.reset > hold.reset &&
    reading.seconds !== null);
}
// A provider can restart both windows together after the five-hour limit.
// A later weekly deadline alone is not evidence of a new allocation.
function restartedPair(previous, readings, start) {
  if (previous.periods?.length !== 2 || readings.length !== 2 || !previous.exhaustedReset ||
      previous.exhaustedReset > start || previous.exhaustedReset <= previous.at) return false;
  const [short, week] = [18000, 604800].map(seconds => previous.periods.find(w => w.seconds === seconds));
  if (!short?.plan || short.reset !== previous.exhaustedReset || week?.plan !== short.plan ||
      !(week.reset > start) || short.slot === week.slot) return false;
  const next = readings.find(w => w.seconds === short.seconds && w.slot === short.slot);
  const weekly = readings.find(w => w.seconds === week.seconds && w.slot === week.slot);
  return next?.plan === short.plan && weekly?.plan === short.plan && weekly.reset > week.reset &&
    next.reset - short.seconds * 1000 >= short.reset &&
    next.reset - short.seconds * 1000 === weekly.reset - week.seconds * 1000;
}
function coversHold(previous, readings, start) {
  if (!previous.periods) {
    return previous.required.every(slot => readings.some(w => w.slot === slot)) &&
      [18000,604800].every(span => readings.some(w => w.seconds === span && w.reset !== null));
  }
  return previous.periods.every(hold => readings.some(w => covers(hold,w,start)));
}

// The required windows are evidence for release, not necessarily exhausted.
// Older rows did not distinguish them; use the first known rollover as a hint.
function resetDue(row, now) {
  if (!row.blocked || row.at >= now || row.resetRetryAt > now) {
    return false;
  }
  let reset = row.exhaustedReset;
  if (reset === undefined) {
    for (const period of row.periods ?? []) {
      if (period.reset !== null && (reset === undefined || period.reset < reset)) {
        reset = period.reset;
      }
    }
  }
  return now >= (reset ?? row.at + 15 * 60_000);
}

function validate(rows) {
  for (const row of rows) {
    if (typeof row.account !== 'string' || !/^[a-f0-9]{64}$/.test(row.owner) ||
        !Number.isFinite(row.started) || !Number.isFinite(row.at) ||
        (row.confirmedVersion !== undefined && !/^[a-f0-9-]{36}$/.test(row.confirmedVersion)) ||
        (row.exhaustedReset != null && !Number.isSafeInteger(row.exhaustedReset)) ||
        (row.resetRetryAt !== undefined && !Number.isSafeInteger(row.resetRetryAt)) ||
        typeof row.blocked !== 'boolean' || !Array.isArray(row.required) ||
        !row.required.every(name => windows.includes(name)) ||
        (row.periods !== undefined && (!Array.isArray(row.periods) || !row.periods.every(validWindow) ||
          (row.blocked && row.required.length && !row.periods.length)))) {
      throw new Error('额度状态记录无效');
    }
  }
  return rows;
}

// A reset timestamp predicts when to refresh. Only an official reading can
// release a hold, including holds recorded by another gateway process.
export function quotaAvailability(root) {
  const store = quotaStore(root);
  const waits = quotaRetryStore(root);
  // Bind deadlines to the publication seen at dispatch. A late error must not
  // attach to a new reading, even if both publications share a millisecond.
  function version(row) {
    return row ? row.readingVersion ?? `${row.started}:${row.at}` : null;
  }
  function readWaits() {
    const rows = waits.read({ create: false });
    if (rows.some(row => !validTime(row.until) || !/^[a-f0-9]{64}$/.test(row.owner))) {
      throw new Error('额度等待记录无效');
    }
    return rows;
  }
  function readPermit(account, owner, now) {
    const row = validate(store.read({ create: false }))
      .find(item => item.account === account && item.owner === owner);
    const reading = version(row);
    const waiting = readWaits().some(item => item.owner === owner && item.account === account &&
      item.reading === reading && item.until > now);
    return { reading, waiting, resetReserved: row?.resetRetryAt > now };
  }
  function deferRead(account, owner, reading, until, now) {
    if (!owner || !validTime(until) || until <= now) {
      return;
    }
    // No quota row is created on a failed first request. Expired entries are
    // pruned on the next failure, and concurrent deadlines can only lengthen.
    waits.change(rows => {
      const active = rows.filter(row => row.until > now);
      const prior = active.find(row => row.account === account && row.owner === owner &&
        row.reading === reading);
      if (prior) {
        prior.until = Math.max(prior.until, until);
      } else {
        active.push({ account, owner, reading, until });
      }
      return active;
    });
  }
  function matchingFault(account, owner, usage, started, at) {
    if (usage.limitReached !== true) return;
    const resets = windows.flatMap(name => {
      const window = usage[name];
      const percent = measuredPercent(window);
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
  function record(account, owner, usage, started, at, resetRetryAt, publication) {
    if (!owner || !usage || usage.error || usage.stale) return;
    if (!Number.isSafeInteger(started) || !Number.isSafeInteger(at) || at < started) return false;
    const present = windows.filter(name => usage[name]);
    const readings = present.map(slot => describe(usage,slot));
    // An idle window can start upstream while the request is in flight.
    // Validate at receipt; keep the request start for ordering and hold release.
    if (readings.some(w => !validWindow(w) || (w.reset !== null && (w.reset <= at ||
        w.seconds !== null && w.reset - w.seconds * 1000 > at)))) return false;
    const blocked = usage.limitReached === true || present.some(name => measuredPercent(usage[name]) === 100);
    if (!blocked && (!present.length || present.some(name => measuredPercent(usage[name]) === null))) return false;
    let accepted = false, published;
    const matched = matchingFault(account, owner, usage, started, at);
    store.change(rows => {
      validate(rows);
      const previous = rows.find(row => row.account === account && row.owner === owner);
      if (resetRetryAt !== undefined && previous?.resetRetryAt !== resetRetryAt) {
        return rows;
      }
      // A concurrent exhausted measurement can add a hold, not replace a
      // newer sample. A fully superseded (non-overlapping) read has no effect.
      // If two readers dispatched in the same millisecond, the permit tells
      // us whether the other publication was already visible at dispatch.
      const superseded = previous && (started < previous.started || at < previous.at ||
        (started === previous.started && publication && publication.reading !== version(previous)));
      if (superseded) {
        if (!blocked || at < previous.started) return rows;
        started = Math.max(started,previous.started);
        at = Math.max(at,previous.at);
      }
      let recoveredVersion;
      if (!blocked && previous?.blocked) {
        if (started <= previous.at) return rows;
        if (!coversHold(previous, readings, started) &&
            (usage.limitReached !== false || !restartedPair(previous, readings, started))) return rows;
        // Retry-After rounding affects normal five-hour rollovers too. Bind the
        // proof to the exact old fault before discarding the exhausted periods.
        const end = previous.exhaustedReset;
        const short = previous.periods?.find(w => w.seconds === 18000 && w.reset === end);
        if (usage.limitReached === false && end > previous.at && end <= started &&
            short?.plan && short.plan === usage.planType &&
            previous.periods.some(w => w.seconds === 604800 && w.plan === short.plan) &&
            [18000,604800].every(seconds => readings.some(w => w.seconds === seconds && w.reset > started))) {
          let faults;
          try { faults = healthStore(root).read({ create: false }); } catch { return rows; }
          const fault = faults.find(f => f.id === account &&
            f.owner === owner && f.reason === 'quota' && f.count === 1 && !f.shared &&
            !f.pendingPid && !f.trial && !f.leaseUntil && f.since <= previous.started &&
            Number.isFinite(f.until) && f.until <= started && Math.abs(f.until - end) <= 2000);
          recoveredVersion = fault?.version;
        }
      }
      accepted = true;
      const required = blocked ? [...new Set([...(previous?.required ?? []), ...present])] : [];
      // Preserve missing windows through partial updates. Never infer the duration
      // of a pre-upgrade hold from its former column position.
      let periods = [];
      if (blocked) {
        if (previous?.blocked && !previous.periods) periods = undefined;
        else periods = [...(previous?.periods ?? []).filter(old => !readings.some(w => covers(old,w,started))), ...readings];
      }
      const others = rows.filter(row => row.account !== account || row.owner !== owner);
      // Keep the proof after recovery so the old fault cannot block the pool
      // again. Every subsequent upstream fault receives a new version.
      const confirmedVersion = matched ?? recoveredVersion ?? previous?.confirmedVersion;
      const exhausted = readings.filter(w => measuredPercent(usage[w.slot]) === 100);
      const resets = exhausted.map(w => w.reset).filter(reset => reset !== null);
      const exhaustedReset = blocked ? (resets.length ? Math.max(...resets) : null) : undefined;
      const sample = superseded ? previous.sample : encodeSample(usage, at, previous?.sample);
      const row = { account, owner, started, at, blocked, required, periods, confirmedVersion,
        exhaustedReset, readingVersion:randomUUID(), sample };
      if (publication && !superseded) published = decodeSample(row);
      return [...others, row];
    });
    // Return the exact committed version to the writer, not a second read
    // which could already belong to another process. Preserve boolean callers.
    if (publication) publication.entry = published;
    return accepted;
  }
  function dueResets(now) {
    const due = validate(store.read({ create: false })).filter(row => resetDue(row, now));
    if (!due.length) {
      return due;
    }
    const pending = readWaits().filter(item => item.until > now);
    return due.filter(row => !pending.some(item => item.account === row.account &&
      item.owner === row.owner && item.reading === version(row)));
  }
  // Reserve the attempt across processes and restarts, not a new observation.
  // A real publication replaces this hint; it never changes admission or history.
  function reserveReset(account, owner, now) {
    let retryAt;
    store.change(rows => {
      const row = validate(rows).find(item => item.account === account && item.owner === owner);
      if (row && resetDue(row, now)) {
        retryAt = now + 5 * 60_000;
        row.resetRetryAt = retryAt;
      }
      return rows;
    });
    return retryAt;
  }
  function ownsReset(account, owner, retryAt) {
    return validate(store.read()).some(row => row.account === account && row.owner === owner &&
      row.blocked && row.resetRetryAt === retryAt);
  }
  function snapshot(samples) {
    let rows;
    try { rows = validate(store.read({create:!samples})); }
    catch (cause) {
      throw Object.assign(new Error('额度状态不可读', { cause }), { code: 'quota_state_unavailable' });
    }
    const accounts = new Map();
    for (const row of rows) {
      if (!accounts.has(row.account)) accounts.set(row.account, new Map());
      accounts.get(row.account).set(row.owner, row.blocked);
      if (!samples) continue;
      const entry = decodeSample(row);
      if (!entry) continue;
      if (!samples.has(row.account)) samples.set(row.account, new Map());
      samples.get(row.account).set(row.owner, entry);
    }
    return accounts;
  }
  function view() {
    const samples = new Map();
    return {blocked:snapshot(samples), samples};
  }
  // Receipt alone cannot prove the query started after the fault expired.
  // Keep dispatch metadata private and never pick a winner among duplicate rows.
  function trialReading(fault, now) {
    const { id, owner, since, until } = fault ?? {};
    if (!id || ![since, until, now].every(t => validTime(t) && Number.isSafeInteger(t))) return null;
    let matches;
    try {
      matches = validate(store.read({ create:false })).filter(row => row.account === id && row.owner === owner);
    } catch { return null; }
    if (matches.length !== 1) return null;
    const [row] = matches;
    const { started, at } = row;
    if (row.blocked || row.required.length || row.periods?.length || row.exhaustedReset != null ||
        row.resetRetryAt !== undefined || !Number.isSafeInteger(started) || !Number.isSafeInteger(at) ||
        started <= since || started < until || started > at || at > now || now - at >= 120_000) return null;
    const entry = decodeSample(row);
    if (!validReadingVersion(entry?.version)) return null;
    const readings = [entry.value.primary, entry.value.secondary];
    for (const seconds of [18000, 604800]) {
      const window = readings.find(w => w?.windowSeconds === seconds);
      const percent = measuredPercent(window);
      if (percent === null || percent >= 100 || !(Date.parse(window.resetAt) > now)) return null;
    }
    return { version:entry.version, started, at };
  }
  function confirmedFaults(identity) {
    const rows = validate(store.read());
    return fault => rows.some(row => row.account === fault.id && row.owner === fault.owner &&
      row.confirmedVersion === fault.version && identity(row.account) === row.owner);
  }
  // A re-authorized account receives a new identity, so a fault recorded under the
  // previous one can never be confirmed or released again. Only an official reading
  // under the current identity that is not older than the fault may supersede it.
  function replacedFaults(identity) {
    const rows = validate(store.read());
    return fault => {
      const current = identity(fault.id);
      if (!current || current === fault.owner) return false;
      return rows.some(row => row.account === fault.id && row.owner === current && row.started >= fault.since && row.at >= row.started);
    };
  }
  return { record, view, snapshot:() => snapshot(), confirmedFaults, replacedFaults, dueResets, reserveReset, ownsReset,
    readPermit, deferRead, trialReading };
}
