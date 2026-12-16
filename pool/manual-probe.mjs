import { createQualityProbe } from './quality.mjs';

// Compatibility for callers that supply a synchronous single-use charge gate.
// All transports now validate the same bounded response and delivery evidence.
export function createManualProbe({ accounts, backendKey, charge, now = Date.now }) {
  return createQualityProbe({ accounts, backendKey, now,
    reserveProbe({ id }) { return charge(id) ? () => {} : null; },
  });
}
