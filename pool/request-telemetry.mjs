// Callback errors may contain private storage details. Never log their text.
const reportTelemetryError = () => console.warn('网关统计回调失败');

// History counts logical requests; physical-attempt callbacks are independent.
export function requestTelemetry(onRequest, { at, start, auth, model, protocol, generate, route }, snapshot) {
  let emitted = false;
  return error => {
    if (!generate || emitted || typeof onRequest !== 'function') return;
    emitted = true;
    const { account, owner, state, retried, task, routeReason } = snapshot();
    const errorType = error ?? state?.error ?? null;
    const reportedModel = state?.model ?? model;
    const record = {
      at, platform: 'OpenAI', account: account ?? null, ...(owner && { owner }),
      model: reportedModel === auth ? null : reportedModel, protocol,
      task: task?.slice(0,12) ?? null,
      routeReason: task && route.links && routeReason ? route.links.source + '/' + routeReason : routeReason,
      success: errorType === 'completion_unknown' ? null : errorType === null, errorType, retried,
      inputTokens: state?.usage.inputTokens ?? null, outputTokens: state?.usage.outputTokens ?? null,
      cachedTokens: state?.usage.cachedTokens ?? null, reasoningTokens: state?.usage.reasoningTokens ?? null,
      ttftMs: state?.first != null ? Math.round(state.first - start) : null,
      outputMs: !errorType && state?.first != null && state.terminal != null ? Math.round(state.terminal - state.first) : null,
      durationMs: Math.round(performance.now() - start),
    };
    try { Promise.resolve(onRequest(record)).catch(reportTelemetryError); } catch { reportTelemetryError(); }
  };
}
