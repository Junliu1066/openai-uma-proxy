// A lost transport is a short-lived routing hint, never evidence of delivery
// or an authorization to replay. A replaced local instance starts clean.
export function transportHints(now) {
  const recent = new Map();
  return {
    mark(row, owner, model) {
      if (!owner) return;
      recent.delete(row.id);
      recent.set(row.id, { port: row.port, owner, model, until: now() + 30_000 });
      if (recent.size > 256) recent.delete(recent.keys().next().value);
    },
    affected(row, model, identity) {
      const hint = recent.get(row.id);
      if (!hint) return false;
      if (hint.until <= now()) { recent.delete(row.id); return false; }
      return hint.port === row.port && hint.model === model && hint.owner === identity(row.id);
    },
  };
}

export function retryWindow(faults, failure, at) {
  if (faults?.some(f => f.until === null)) return undefined;
  const until = Math.max(failure?.until ?? 0, ...(faults ?? []).map(f => f.until));
  const seconds = Math.ceil((until - at) / 1000);
  return seconds > 0 ? String(seconds) : undefined;
}

// Only real upstream bytes renew the idle deadline. Comments go directly to
// the downstream, never through the observer or into a partial SSE frame.
export function keepStreamAlive(incoming, res, heartbeatMs, idleMs, onIdle) {
  let tail = '', boundary = true;
  const idle = idleMs > 0 ? setTimeout(expire, idleMs).unref() : null;
  const heartbeat = Number.isSafeInteger(heartbeatMs) && heartbeatMs > 0 && heartbeatMs <= 0x7fffffff
    ? setTimeout(tick, heartbeatMs).unref() : null;
  function expire() {
    stop();
    if (incoming.destroyed || res.destroyed || res.writableEnded) return;
    onIdle();
    incoming.destroy(new Error('Upstream response stalled'));
  }
  function tick() {
    if (incoming.destroyed || res.destroyed || res.writableEnded) return;
    if (boundary && !res.writableNeedDrain && !incoming.isPaused()) res.write(': keep-alive\n\n');
    heartbeat.refresh();
  }
  function observe(chunk) {
    idle?.refresh();
    if (!heartbeat) return;
    tail = (tail + chunk.subarray(-3).toString('latin1')).slice(-3);
    boundary = tail.endsWith('\n\n') || tail === '\n\r\n';
    heartbeat.refresh();
  }
  function stop() {
    clearTimeout(idle);
    clearTimeout(heartbeat);
    incoming.off('data', observe);
    incoming.off('end', stop);
    incoming.off('close', stop);
    res.off('close', stop);
  }
  incoming.on('data', observe);
  incoming.once('end', stop);
  incoming.once('close', stop);
  res.once('close', stop);
}
