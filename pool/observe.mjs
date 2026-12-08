import { messagesObserver } from './messages-observer.mjs';

// The observer never changes upstream bytes. Buffers are per request and bounded;
// only typed counters, a model ID and monotonic timestamps escape the parser.
const frameLimit = 64 * 1024;
const jsonLimit = 1024 * 1024;
const text = value => typeof value === 'string' && value.length > 0;
export function modelId(value) {
  return typeof value === 'string' && /^[a-z\d][a-z\d._:/-]{0,127}$/i.test(value) &&
    !/^(?:sk-|pool\.|uma(?:-pool)?\.|eyJ|[a-f\d]{64}$)/i.test(value) && !/\s/.test(value) ? value : null;
}
export function requestModel(body) {
  if (!body || body.length > jsonLimit) return null;
  try { return modelId(JSON.parse(body).model); } catch { return null; }
}
export const isResponsesSse = (type, encoding) =>
  /^text\/event-stream(?:\s*;|$)/i.test(type ?? '') && (!encoding || encoding === 'identity');

function sseReader(event, onInvalid) {
  let parts = [], bytes = 0, data = [], size = 0, skip = false, name = '';
  function line() {
    const value = bytes > frameLimit ? null : Buffer.concat(parts, bytes).toString('utf8').replace(/\r$/, '');
    parts = []; bytes = 0;
    if (value === '') {
      if (!skip && data.length) event(data.join('\n'), name);
      if (skip) onInvalid();
      data = []; size = 0; skip = false; name = '';
    } else if (value === null) skip = true;
    else if (!skip && value.startsWith('event:')) name = value.slice(6).trim();
    else if (!skip && value.startsWith('data:')) {
      size += Buffer.byteLength(value);
      if (size <= frameLimit) data.push(value.slice(5).replace(/^ /, ''));
      else skip = true;
    }
  }
  function push(chunk) {
    for (let pos = 0; pos < chunk.length;) {
      const end = chunk.indexOf(10, pos);
      const part = chunk.subarray(pos, end < 0 ? chunk.length : end);
      bytes += part.length;
      if (bytes <= frameLimit && part.length) parts.push(Buffer.from(part));
      if (end < 0) break;
      line(); pos = end + 1;
    }
  }
  return { push, end() { if (skip || data.length || bytes) onInvalid(); } };
}

function extractUsage(raw, chat) {
  const fields = {
    inputTokens: chat ? raw?.prompt_tokens : raw?.input_tokens,
    outputTokens: chat ? raw?.completion_tokens : raw?.output_tokens,
    totalTokens: raw?.total_tokens,
    cachedTokens: (chat ? raw?.prompt_tokens_details : raw?.input_tokens_details)?.cached_tokens,
    reasoningTokens: (chat ? raw?.completion_tokens_details : raw?.output_tokens_details)?.reasoning_tokens,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, n]) => Number.isSafeInteger(n) && n >= 0));
}

const responseDeltas = new Set(['response.output_text.delta', 'response.refusal.delta', 'response.function_call_arguments.delta']);
function chatOutput(delta) {
  return text(delta?.content) || text(delta?.refusal) || text(delta?.function_call?.name) || text(delta?.function_call?.arguments) ||
    (Array.isArray(delta?.tool_calls) && delta.tool_calls.some(tool => text(tool?.function?.name) || text(tool?.function?.arguments)));
}

const chatFinishReasons = new Set(['stop', 'tool_calls', 'function_call']);

function usableResponseOutput(item) {
  switch (item?.type) {
    case 'message':
      return item.role === 'assistant' && Array.isArray(item.content) && item.content.some(part =>
        part?.type === 'output_text' && text(part.text) || part?.type === 'refusal' && text(part.refusal));
    case 'function_call':
      return text(item.call_id) && text(item.name) && text(item.arguments);
    case 'custom_tool_call':
      return text(item.call_id) && text(item.name) && typeof item.input === 'string';
    case 'computer_call':
      return text(item.call_id) && text(item.action?.type);
    case 'web_search_call':
      return item.status === 'completed' && text(item.id) && text(item.action?.type);
    case 'file_search_call':
      return item.status === 'completed' && text(item.id) && Array.isArray(item.queries) && item.queries.some(text);
    case 'code_interpreter_call':
      return item.status === 'completed' && text(item.id) && text(item.code);
    case 'image_generation_call':
      return item.status === 'completed' && text(item.id) && text(item.result);
    case 'mcp_call':
      return text(item.name) && item.error == null && text(item.output);
    case 'mcp_approval_request':
      return text(item.id) && text(item.name) && text(item.server_label) && text(item.arguments);
    default:
      return false;
  }
}

export function observeBody(protocol, type, encoding, now = performance.now.bind(performance), onFailure, onResponseId, onChat, trial, onMessageTools) {
  const chat = protocol === 'chat_completions';
  const streaming = isResponsesSse(type, encoding);
  const json = (!encoding || encoding === 'identity') && /^application\/json(?:\s*;|$)/i.test(type ?? '');
  const state = { model: null, usage: {}, completed: false, error: null, first: null, terminal: null };
  const messages = protocol === 'messages' && messagesObserver(state, streaming, now, modelId, onFailure, onMessageTools);
  let parts = [], size = 0;
  const chatChoices = trial && chat ? new Map() : null;
  let invalidFrame = false, validTerminal = false, done = false, chatEvidence = false;
  function inspectTrial(obj, kind, response) {
    if (!trial) return;
    if (!chat) {
      if (!streaming || kind === 'response.completed') {
        const output = response?.output;
        validTerminal = response?.status === 'completed' && text(response.id) && Array.isArray(output) &&
          output.every(item => text(item?.type) && (item.status === undefined || item.status === 'completed')) &&
          output.some(usableResponseOutput);
      }
      return;
    }
    if (!Array.isArray(obj.choices)) return;
    for (const choice of obj.choices) {
      const index = choice?.index;
      if (done || !Number.isSafeInteger(index) || index < 0 || index >= trial.choices || chatChoices.size >= frameLimit) {
        invalidFrame = true;
        continue;
      }
      const previous = chatChoices.get(index);
      if (previous?.finished) invalidFrame = true;
      const message = streaming ? choice.delta : choice.message;
      const output = previous?.output || chatOutput(message);
      const tool = previous?.tool || chatOutput({ function_call: message?.function_call, tool_calls: message?.tool_calls });
      const reason = choice.finish_reason;
      const finished = chatFinishReasons.has(reason);
      if (finished && reason !== 'stop' && !tool) invalidFrame = true;
      chatChoices.set(index, {output, tool, finished});
    }
  }
  function accept(obj, name) {
    if (!obj || typeof obj !== 'object') return;
    if (messages) return messages.accept(obj, name);
    const kind = obj.type ?? name;
    const response = !chat && streaming ? obj.response : obj;
    inspectTrial(obj, kind, response);
    if (!chat && (!streaming || kind === 'response.completed')) {
      if (!response || (!streaming && response.status == null && !(Array.isArray(response.output) && response.output.some(usableResponseOutput)))) state.unconfirmed = true;
      if (Array.isArray(response?.output) && response.output.some(item =>
        ['incomplete', 'failed', 'cancelled', 'in_progress', 'queued'].includes(item?.status))) state.error = 'incomplete';
    }
    if (chat && Array.isArray(obj.choices) && obj.choices.some(c =>
      chatOutput(streaming ? c?.delta : c?.message) || chatFinishReasons.has(c?.finish_reason))) chatEvidence = true;
    if (obj.error || response?.error || kind === 'error' || kind === 'response.failed') onFailure?.(obj);
    if (!chat && (!streaming || kind === 'response.completed') && typeof response?.id === 'string' && response.id.trim()) {
      onResponseId?.(response.id.trim());
    }
    state.model = modelId(response?.model) ?? state.model;
    Object.assign(state.usage, extractUsage(response?.usage, chat));
    if (!streaming && obj.error?.code === 'model_not_found') state.error = 'model_not_found';
    else if (!streaming && obj.error === 'Invalid API key') state.error = 'instance_key_rejected';
    else if (obj.error || response?.error || kind === 'error' || kind === 'response.failed' || response?.status === 'failed') state.error = 'upstream_error';
    else if (kind === 'response.incomplete' || kind === 'response.cancelled' ||
      ((!streaming || kind === 'response.completed') && ['incomplete', 'cancelled', 'in_progress', 'queued'].includes(response?.status)) ||
      (chat && Array.isArray(obj.choices) && obj.choices.some(c => ['length', 'content_filter'].includes(c?.finish_reason)))) state.error = 'incomplete';
    if (chat && !state.error) onChat?.(obj,streaming);
    if (!streaming) {
      state.completed = chat ? Array.isArray(obj.choices) && obj.choices.length > 0 : obj.status === 'completed' || (obj.status == null && Array.isArray(obj.output));
      return;
    }
    if (state.first === null && (chat ? Array.isArray(obj.choices) && obj.choices.some(c => chatOutput(c?.delta)) : responseDeltas.has(kind) && text(obj.delta))) state.first = now();
    // Usage-only and [DONE] trailers can arrive well after generation finishes.
    if (chat && Array.isArray(obj.choices) && obj.choices.some(c => text(c?.finish_reason))) {
      state.terminal = now();
      const choice = obj.choices[0];
      state.chatFinished = obj.choices.length === 1 && (choice?.index ?? 0) === 0 &&
        chatFinishReasons.has(choice?.finish_reason);
    }
    if (!chat && kind === 'response.completed') { state.completed = true; state.terminal ??= now(); }
  }
  const pushEvent = sseReader((raw, name) => {
    if (chat && raw === '[DONE]') { done = true; state.completed = true; state.terminal ??= now(); return; }
    try { accept(JSON.parse(raw), name); } catch { invalidFrame = true; state.unconfirmed = true; }
  }, () => { invalidFrame = true; state.unconfirmed = true; });
  return {
    push(chunk) {
      if (streaming) pushEvent.push(chunk);
      else if (json && size <= jsonLimit) {
        size += chunk.length;
        if (size <= jsonLimit) parts.push(Buffer.from(chunk)); else parts = [];
      }
    },
    end() {
      if (streaming) pushEvent.end();
      if (json && size <= jsonLimit) {
        try { accept(JSON.parse(Buffer.concat(parts, size))); } catch { state.error ??= 'invalid_response'; }
      }
      parts = [];
      // Unreadable representations and empty Chat trailers cannot establish completion.
      if (invalidFrame || chat && !chatEvidence) state.unconfirmed = true;
      if (!state.completed && !invalidFrame && (streaming || json && size <= jsonLimit)) state.error ??= 'incomplete';
      if (trial && chat) {
        validTerminal = (!streaming || done) && chatChoices.size === trial.choices && chatChoices.size > 0 &&
          [...chatChoices.values()].every(choice => choice.finished && choice.output);
      }
      if (trial) state.trialCompleted = (messages ? messages.trialComplete() : validTerminal) && !invalidFrame && !state.error;
    },
    state,
    result() {
      return state.completed && Object.keys(state.usage).length ? { completed: true, usage: { ...state.usage } } : { completed: state.completed };
    },
  };
}

// Preserve the legacy management-probe API.
export const inspectResponsesSse = () => observeBody('responses', 'text/event-stream');
