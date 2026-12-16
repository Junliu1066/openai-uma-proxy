import { measuredPercent } from '../pool/quota-cycles.mjs';

// Never turn the rounded UI percentage into an admission decision.
export function quotaHeadroom(entry, now) {
  if (entry?.pendingLimit) return 0;
  if (!Number.isFinite(entry?.at) || !Number.isFinite(now) || now < entry.at || now - entry.at >= 60_000) return null;
  const usage = entry.value;
  if (!usage || usage.stale || usage.error) return null;
  const windows = [usage.primary, usage.secondary].filter(Boolean);
  if (windows.some(w => w.resetAt && !(Date.parse(w.resetAt) > now))) return null;
  if (usage.limitReached === true) return 0;
  const used = windows.map(measuredPercent).filter(p => p !== null);
  return used.length ? 100 - Math.max(...used) : null;
}

export const quotaInterval = 30_000;

// Predict only within the same reset window. Unknown or flat readings are
// insufficient evidence to abandon a warm account.
export function depletionMs(entry, now) {
  const previous = entry?.previous;
  if (quotaHeadroom(entry, now) == null || !previous) return Infinity;
  const elapsed = entry.at - previous.at;
  if (elapsed < quotaInterval / 2 || elapsed > 2 * quotaInterval ||
      quotaHeadroom(previous, previous.at) == null) return Infinity;
  let first = Infinity;
  for (const key of ['primary', 'secondary']) {
    const a = previous.value[key], b = entry.value[key];
    const reset = Date.parse(b?.resetAt);
    const before = measuredPercent(a), after = measuredPercent(b);
    if (before === null || after === null || a.resetAt !== b.resetAt || !(reset > now) || after <= before) continue;
    const end = entry.at + elapsed * (100 - after) / (after - before);
    if (end < reset) first = Math.min(first, Math.max(0, end - now));
  }
  return first;
}
