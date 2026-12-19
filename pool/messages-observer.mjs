const count = n => Number.isSafeInteger(n) && n >= 0;
const text = s => typeof s === 'string' && s.length > 0;
const goodStop = new Set(['end_turn','tool_use','stop_sequence']);

// The wire protocol reports fresh, cache-read, and cache-write input separately.
// History expects total input inclusive of cache. Delta usage is cumulative.
export function messagesObserver(state, streaming, now, safeModel, onFailure, onTools) {
  const tools = new Set();
  let toolStop = false;
  function collect(block) {
    if (block?.type !== 'tool_use') return;
    if (typeof block.id !== 'string' || !block.id || block.id.length > 512 || tools.size >= 128) state.unconfirmed = true;
    else tools.add(block.id);
  }
  const counters = {};
  let started = false, output = false, stopped = false;
  let nextBlock = 0, blockOpen = false;
  function usage(raw) {
    if (!raw) return;
    for (const key of ['input_tokens','cache_read_input_tokens','cache_creation_input_tokens','output_tokens']) {
      if (count(raw[key])) counters[key] = raw[key];
    }
    const input = counters.input_tokens + (counters.cache_read_input_tokens ?? 0) + (counters.cache_creation_input_tokens ?? 0);
    if (count(input)) state.usage.inputTokens = input;
    if (count(counters.cache_read_input_tokens)) state.usage.cachedTokens = counters.cache_read_input_tokens;
    if (count(counters.output_tokens)) state.usage.outputTokens = counters.output_tokens;
    const reasoning = raw.output_tokens_details?.thinking_tokens;
    if (count(reasoning)) state.usage.reasoningTokens = reasoning;
  }
  function reason(r) {
    stopped = goodStop.has(r); toolStop = r === 'tool_use';
    if (!stopped) state.error ??= 'incomplete';
  }
  function useful(block) {
    return text(block?.text) || text(block?.thinking) || text(block?.partial_json) || text(block?.name);
  }
  return {
    accept(obj, name) {
      const kind = obj?.type;
      if (obj?.error || kind === 'error') { state.error = 'upstream_error'; onFailure?.(obj); return; }
      if (name && kind !== name || state.completed) { state.unconfirmed = true; return; }
      if (!streaming || kind === 'message_start') {
        const msg = streaming ? obj.message : obj;
        if (started || msg?.type !== 'message' || msg.role !== 'assistant' || !text(msg.id) || !Array.isArray(msg.content)) { state.unconfirmed = true; return; }
        started = true;
        state.model = safeModel(msg.model);
        usage(msg.usage); msg.content.forEach(collect);
        if (!streaming) { reason(msg.stop_reason); state.completed = stopped; output = msg.content.some(useful); }
      } else if (kind !== 'ping') {
        if (!started) { state.unconfirmed = true; return; }
        if (kind === 'content_block_start' || kind === 'content_block_delta' || kind === 'content_block_stop') {
          const opening = kind === 'content_block_start';
          if (stopped || obj.index !== nextBlock || opening === blockOpen) { state.unconfirmed = true; return; }
          if (kind === 'content_block_stop') { blockOpen = false; nextBlock++; return; }
          const block = opening ? obj.content_block : obj.delta;
          if (!text(block?.type)) { state.unconfirmed = true; return; }
          if (opening) { blockOpen = true; collect(block); }
          if (useful(block)) { output = true; state.first ??= now(); }
        } else if (kind === 'message_delta') {
          if (blockOpen || stopped) state.unconfirmed = true;
          reason(obj.delta?.stop_reason); usage(obj.usage);
        } else if (kind === 'message_stop') {
          if (blockOpen || !stopped) state.unconfirmed = true;
          state.completed = stopped && !blockOpen; state.terminal ??= now();
        }
      }
      if (state.completed && toolStop && !state.error && !state.unconfirmed && tools.size) onTools?.(tools);
    },
    trialComplete: () => started && stopped && output && state.completed && !state.unconfirmed,
  };
}
