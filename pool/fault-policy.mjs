// Classify evidence only. Admission and clearing still require a live ledger lease.
export const isLimit = f => f.reason === 'rate' || f.reason === 'quota';
export const blocksDomain = f => f.reason === 'rate' || (f.reason === 'quota' && !f.accountOnly);

export function isTransientFault(f) {
  if (f.reason === 'connection') {
    return f.model === null;
  }
  return (f.reason === 'overload' || f.reason === 'temporary') &&
    typeof f.model === 'string' && f.model.length > 0;
}

// A request with an unobservable model may have produced an account-wide 503.
// Only a new, explicitly named real request can verify such an ambiguous hold.
export function isRequestTrialFault(f) {
  return isTransientFault(f) ||
    (f.model === null && (f.reason === 'temporary' || f.reason === 'overload'));
}

export function recoveryPhase(f, now) {
  if (f.pending || f.probing) {
    return 'busy';
  }
  // A shared quota row may represent a billing refusal, including older rows
  // that retained a finite Retry-After. One account cannot prove its release.
  if (f.reason === 'quota' && f.shared) {
    return 'held';
  }
  if (f.until != null && f.until > now) return 'waiting';
  if (f.reason === 'auth') return f.credentialChanged === true ? 'due' : 'expired';
  if (f.reason === 'model') return f.recoverable && f.until != null ? 'manual' : 'held';
  if (f.reason === 'quality' || !Number.isFinite(f.until)) return 'held';
  return 'due';
}

export function accountStatus({ authorized, running, readable, exhausted, restricted, qualityError, faults, now }) {
  let accountBlocked = false, modelBlocked = false, expired = false;
  let deadline = null, indefinite = false;
  for (const fault of faults) {
    // Keep a known deadline until confirmation clears the row, even for Retry-After: 0.
    if (!fault.model && Number.isFinite(fault.until)) deadline = Math.max(deadline ?? 0, fault.until);
    const phase = recoveryPhase(fault, now);
    if (phase === 'due' || phase === 'manual') continue;
    if (fault.model) {
      modelBlocked = true;
      continue;
    }
    accountBlocked = true;
    if (phase === 'expired') expired = true;
    if (phase !== 'waiting') indefinite = true;
  }
  const cooldownUntil = deadline !== null && !indefinite ? new Date(deadline).toISOString() : null;
  let state = 'ready';
  if (!authorized) state = 'unauthorized';
  else if (!running) state = 'stopped';
  else if (!readable) state = 'unknown';
  else if (expired) state = 'expired';
  else if (exhausted || restricted || accountBlocked) state = 'cooldown';
  else if (qualityError) state = 'unknown';
  else if (modelBlocked) state = 'partial';
  else if (faults.length) state = 'recovering';
  return { state, cooldownUntil };
}
