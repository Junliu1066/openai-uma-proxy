export const emptyStats = () => ({
  requests: 0, ok: 0, failed: 0, lastStatus: null, lastAt: null,
  inputTokens: 0, outputTokens: 0, cachedTokens: 0,
  consecutive429: 0, cooldownUntil: null, lastError: null,
});

export function createMetrics(now) {
  const events = [];
  const statistics = new Map();
  function event(action, fields = {}) {
    events.unshift({ at: new Date(now()).toISOString(), action, ...fields });
    if (events.length > 100) events.pop();
  }

  function observeResult({ id, status, path, completed, usage, interrupted, retried }) {
    const time = now();
    const stats = statistics.get(id) ?? emptyStats();
    const unknown = completed === null && !interrupted;
    const succeeds = !unknown && status >= 200 && status < 300 && !interrupted && completed !== false;
    stats.requests++;
    if (unknown) stats.unknown = (stats.unknown ?? 0) + 1;
    else if (succeeds) stats.ok++;
    else stats.failed++;
    stats.lastAt = new Date(time).toISOString();
    stats.lastStatus = status;
    for (const field of ['inputTokens', 'outputTokens', 'cachedTokens']) {
      stats[field] = Math.min(Number.MAX_SAFE_INTEGER, stats[field] + (usage?.[field] ?? 0));
    }
    stats.consecutive429 = status === 429 ? stats.consecutive429 + 1 : 0;
    stats.lastError = succeeds || unknown ? null : interrupted ? 'interrupted' : status >= 400 ? `http_${status}` : 'incomplete_response';
    statistics.set(id, stats);
    const action = path === '/v1/messages' ? 'messages' : path === '/v1/models' ? 'models' : path === '/v1/chat/completions' ? 'chat.completions' : 'responses';
    event(action, {
      id, status, ...(completed !== undefined && { completed }), ...(usage && { usage }),
      ...(interrupted && { interrupted }), ...(retried && { retried }),
    });
  }
  return { event, events, statistics, observeResult };
}
