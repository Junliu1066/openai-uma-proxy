import { parseEvidence } from './response-metadata.mjs';

// Inspect the entire bounded error, not just the message selected for health
// classification. Conflicting evidence vetoes every kind of automatic retry.
const transport = /\beof\b|end of file|connection reset|broken pipe|timeout|timed out|goaway|\bstream error|protocol_error|tls handshake|handshake failure|dial tcp|proxyconnect|no such host|connection refused|network is unreachable|econnreset|etimedout|epipe|socket hang up|connection aborted|premature close/i;
const directHandshake = /^(?:Post "https?:\/\/[^"\r\n]*": )?(?:utls: )?TLS handshake: EOF$/i;
const explicitOverload = /^(?:auth_unavailable: )?no auth available \(last upstream error: server_is_overloaded(?:: busy)?\)$/i;

const malformed = Symbol('malformed rejection');

// Repeated fields are comma-joined by node:http; a single veto wins.
export function retryVeto(headers) {
  return /(?:^|,)\s*false\s*(?:,|$)/i.test(headers['x-should-retry'] ?? '');
}

export function relayDelivery(status, payload) {
  if (!payload || (status < 500 && status !== 401 && status !== 429)) return null;
  if (payload === malformed) return 'unknown';
  const direct = payload?.error ?? payload;
  const notSent = status >= 500 && !payload.response && typeof direct?.message === 'string' && directHandshake.test(direct.message);
  const pending = [payload];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (transport.test(value) || (/no auth available\b/i.test(value) && !explicitOverload.test(value))) return 'unknown';
    } else if (value && typeof value === 'object') {
      // Usage, output or competing error envelopes contradict a pre-send rejection.
      if (value.usage != null || value.output != null || value.choices != null || value.output_text != null ||
          value.error != null && value.response?.error != null) return 'unknown';
      for (const [key, field] of Object.entries(value)) {
        if (notSent && value === direct && key === 'message') continue;
        if (typeof field === 'string' || field && typeof field === 'object') pending.push(field);
      }
    }
  }
  return notSent ? 'not_sent' : null;
}

// The gateway only passes a complete, uncompressed error of at most 64 KiB.
// A plain response may still establish a rate hold. Never elect a winner among
// duplicate JSON keys or try to reconstruct a malformed error to authorize replay.
export function readRejection(bytes) {
  if (!bytes.length) return null;
  try { return parseEvidence(bytes); }
  catch {
    const raw = bytes.toString('utf8');
    return /^\s*[\[{"]/.test(raw) || raw.includes('\uFFFD') ? malformed : raw;
  }
}
