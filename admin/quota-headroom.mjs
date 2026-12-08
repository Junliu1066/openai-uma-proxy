// A routing hint, never an authorization decision or permission to exceed a limit.
export function quotaHeadroom(entry, now) {
  if (!Number.isFinite(entry?.at) || !Number.isFinite(now) || now < entry.at || now - entry.at >= 60_000) return null;
  const usage = entry.value;
  if (!usage || usage.stale || usage.error) return null;
  const windows = [usage.primary, usage.secondary].filter(Boolean);
  if (windows.some(w => w.resetAt && !(Date.parse(w.resetAt) > now))) return null;
  if (usage.limitReached === true) return 0;
  const used = windows.map(w => w.usedPercent).filter(p => Number.isFinite(p) && p >= 0 && p <= 100);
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
    if (!a || !b || a.resetAt !== b.resetAt || !(reset > now) ||
        !Number.isFinite(a.usedPercent) || !Number.isFinite(b.usedPercent) ||
        a.usedPercent < 0 || b.usedPercent > 100 || b.usedPercent <= a.usedPercent) continue;
    const end = entry.at + elapsed * (100 - b.usedPercent) / (b.usedPercent - a.usedPercent);
    if (end < reset) first = Math.min(first, Math.max(0, end - now));
  }
  return first;
}
