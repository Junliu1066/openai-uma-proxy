import { measuredPercent, rawQuotaPercent } from './quota-cycles.mjs';

// Only these fields cross the process boundary. In particular, never serialize
// the normalized usage object itself (email, unknown extensions and symbols).
const plan = text => typeof text === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(text) ? text : null;
const timestamp = text => typeof text === 'string' && text.length <= 40 &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(text) &&
  Number.isFinite(Date.parse(text)) ? text : null;

function subscription(value) {
  if (!value || typeof value.active !== 'boolean') return null;
  return { active:value.active, plan:plan(value.plan), expiresAt:timestamp(value.expiresAt),
    cancelsAt:timestamp(value.cancelsAt) };
}
function credits(value) {
  if (typeof value?.hasCredits !== 'boolean' || typeof value.unlimited !== 'boolean') return null;
  return { hasCredits:value.hasCredits, unlimited:value.unlimited };
}
function encodeWindow(window) {
  if (!window) return null;
  const raw = measuredPercent(window);
  const usedPercent = raw === null ? null : Math.round(raw * 10) / 10;
  return { raw, usedPercent, windowSeconds:window.windowSeconds ?? null,
    resetAt:window.resetAt == null ? null : new Date(Date.parse(window.resetAt)).toISOString() };
}
export function encodeSample(value, at, prior) {
  return { at, planType:plan(value.planType), limitReached:value.limitReached === true,
    primary:encodeWindow(value.primary), secondary:encodeWindow(value.secondary),
    credits:credits(value.credits), subscription:subscription(value.subscription) ?? subscription(prior?.subscription) };
}

function decodeWindow(window, at) {
  if (window === null) return null;
  if (!window || typeof window !== 'object') return undefined;
  const {raw, usedPercent, windowSeconds, resetAt} = window;
  if (raw === null ? usedPercent !== null : !Number.isFinite(raw) || raw < 0 || raw > 100 ||
      usedPercent !== Math.round(raw * 10) / 10) return undefined;
  if (windowSeconds !== null && (!Number.isSafeInteger(windowSeconds) || windowSeconds <= 0 || windowSeconds > 8.64e12)) return undefined;
  if (resetAt !== null && (!timestamp(resetAt) || Date.parse(resetAt) <= at ||
      windowSeconds !== null && Date.parse(resetAt) - windowSeconds * 1000 > at)) return undefined;
  return { [rawQuotaPercent]:raw, usedPercent, windowSeconds, resetAt };
}

// Optional display data cannot establish or clear a hold. A legacy or malformed
// sample is unknown, even when the row has a perfectly valid admission decision.
export function decodeSample(row) {
  const { sample, owner, readingVersion:version } = row;
  if (!sample || typeof version !== 'string' || !/^[a-f0-9-]{36}$/.test(version) ||
      !Number.isSafeInteger(sample.at) || Math.abs(sample.at) > 8.64e15 || sample.at > row.at ||
      typeof sample.limitReached !== 'boolean') return;
  const { at, limitReached } = sample;
  const primary = decodeWindow(sample.primary,at), secondary = decodeWindow(sample.secondary,at);
  if (primary === undefined || secondary === undefined) return;
  const exhausted = limitReached || [primary,secondary].some(w => measuredPercent(w) === 100);
  if (!exhausted && ![primary,secondary].some(w => measuredPercent(w) !== null)) return;
  if (!row.blocked && (exhausted || at !== row.at)) return;
  return { owner, at, version, pendingLimit:row.blocked && !exhausted,
    value:{ email:null, planType:plan(sample.planType), primary, secondary, limitReached,
      credits:credits(sample.credits), subscription:subscription(sample.subscription), fetchedAt:new Date(at).toISOString() } };
}
