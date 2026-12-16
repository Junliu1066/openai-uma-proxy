import { messagesObserver } from './messages-observer.mjs';
import { parseEvidence, terminalMetadata } from './response-metadata.mjs';

// The observer never changes upstream bytes. Buffers are per request and bounded;
// only typed counters, a model ID and monotonic timestamps escape the parser.
const frameLimit = 64 * 1024;
const jsonLimit = 1024 * 1024;
const text = value => typeof value === 'string' && value.trim().length > 0;
const validResponseId = value => text(value) && value.length <= 512;
export function modelId(value) {
  return typeof value === 'string' && /^[a-z\d][a-z\d._:/-]{0,127}$/i.test(value) &&
    !/^(?:sk-|pool\.|uma(?:-pool)?\.|eyJ|[a-f\d]{64}$)/i.test(value) && !/\s/.test(value) ? value : null;
}
export function requestModel(body, parsed) {
  if (!body || body.length > jsonLimit) return null;
  try { return modelId((parsed === undefined ? JSON.parse(body) : parsed)?.model); } catch { return null; }
}
export const isResponsesSse = (type, encoding) =>
  /^text\/event-stream(?:\s*;|$)/i.test(type ?? '') && (!encoding || encoding === 'identity');

function sseReader(event, onInvalid, onLarge) {
  const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  let parts = [], bytes = 0, data = [], size = 0, skip = false, name = '', metadata;
  function promote() {
    metadata = terminalMetadata();
    if (data.length) metadata.push(Buffer.from(data.join('\n') + '\n'));
    data = [];
  }
  function line() {
    let value = null;
    if (bytes <= frameLimit) {
      try { value = decoder.decode(Buffer.concat(parts,bytes)).replace(/\r$/, ''); }
      catch { skip = true; }
    }
    parts = []; bytes = 0;
    if (value === '') {
      if (skip) onInvalid();
      else if (metadata) onLarge(metadata.finish(true, name));
      else if (data.length) event(data.join('\n'), name);
      data = []; size = 0; skip = false; name = ''; metadata = undefined;
    } else if (value === null) {
      if (!metadata) skip = true;
    } else if (!skip && value.startsWith('event:')) {
      const nextName = value.slice(6).trim();
      if (name && name !== nextName) skip = true;
      name = nextName;
    }
    else if (!skip && value.startsWith('data:')) {
      size += Buffer.byteLength(value);
      const field = value.slice(5).replace(/^ /, '');
      if (metadata) metadata.push(Buffer.from('\n' + field));
      else if (size <= frameLimit) data.push(field);
      else if (onLarge) { promote(); metadata.push(Buffer.from(field)); }
      else skip = true;
    }
  }
  function push(chunk) {
    for (let pos = 0; pos < chunk.length;) {
      const end = chunk.indexOf(10, pos);
      const part = chunk.subarray(pos, end < 0 ? chunk.length : end);
      if (bytes + part.length <= frameLimit) {
        if (part.length) parts.push(Buffer.from(part));
      } else if (onLarge && !skip) {
        if (bytes <= frameLimit) {
          // Drain the already buffered part once, even for one-byte fragments.
          const prefix = Buffer.concat([...parts, part.subarray(0, 5)]);
          if (prefix.subarray(0, 5).toString() !== 'data:') skip = true;
          else {
            if (!metadata) promote(); else metadata.push(Buffer.from('\n'));
            metadata.push(prefix.subarray(5));
            metadata.push(part.subarray(5));
          }
          parts = [];
        } else metadata.push(part);
      } else skip = true;
      bytes += part.length;
      if (end < 0) break;
      line(); pos = end + 1;
    }
  }
  return { push, end() { if (skip || metadata || data.length || bytes) onInvalid(); } };
}

function extractUsage(raw, chat) {
  const fields = {
    inputTokens: chat ? raw?.prompt_tokens : raw?.input_tokens,
    outputTokens: chat ? raw?.completion_tokens : raw?.output_tokens,
    totalTokens: raw?.total_tokens,
    cachedTokens: (chat ? raw?.prompt_tokens_details : raw?.input_tokens_details)?.cached_tokens,
    reasoningTokens: (chat ? raw?.completion_tokens_details : raw?.output_tokens_details)?.reasoning_tokens,
  };
  const result = Object.fromEntries(Object.entries(fields).filter(([, n]) => Number.isSafeInteger(n) && n >= 0));
  const {inputTokens, outputTokens, totalTokens} = result;
  // Counters describe one snapshot. Inconsistent totals make the pair
  // incomparable; an invalid subset alone need not discard its parent.
  if (totalTokens !== undefined && (inputTokens > totalTokens || outputTokens > totalTokens ||
      inputTokens !== undefined && outputTokens !== undefined && inputTokens + outputTokens !== totalTokens)) return {};
  if (result.cachedTokens > inputTokens) delete result.cachedTokens;
  if (result.reasoningTokens > outputTokens) delete result.reasoningTokens;
  return result;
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
  // The wire format may omit a model. Once reported, every frame must agree
  // with the requested model; a matching trailer cannot undo a conflict.
  function observedModel(value) {
    const name = modelId(value);
    if (trial?.model && value !== undefined && name !== trial.model) {
      state.unconfirmed = true;
    }
    return name;
  }
  if (protocol === 'images') {
    // Bound telemetry independently of forwarding. Larger bodies remain unconfirmed.
    const limit = 16 * 1024 * 1024;
    let chunks = [], bytes = 0;
    return {
      state,
      push(chunk) {
        if (!json || bytes > limit) return;
        bytes += chunk.length;
        if (bytes <= limit) chunks.push(chunk);
        else chunks = [];
      },
      end() {
        if (!json || bytes > limit) { state.unconfirmed = true; return; }
        try {
          const raw = Buffer.concat(chunks, bytes);
          const obj = trial ? parseEvidence(raw) : JSON.parse(raw);
          if (obj?.error) { state.error = 'upstream_error'; onFailure?.(obj); return; }
          if (!Array.isArray(obj?.data) || !obj.data.length ||
              !obj.data.every(item => text(item?.b64_json) || text(item?.url))) {
            state.error = 'invalid_response'; return;
          }
          state.usage = extractUsage(obj.usage, false);
          state.completed = true;
          if (trial) {
            state.model = observedModel(obj.model);
            state.trialCompleted = !state.unconfirmed;
          }
        } catch { state.error = 'invalid_response'; }
        finally { chunks = []; }
      },
      commitResponse() {},
      result: () => ({ completed: state.completed, usage: state.usage }),
    };
  }
  const messages = protocol === 'messages' &&
    messagesObserver(state, streaming, now, observedModel, onFailure, onMessageTools);
  let parts = [], size = 0;
  const chatChoices = trial && chat ? new Map() : null;
  let invalidFrame = false, validTerminal = false, done = false, chatEvidence = false;
  function inspectTrial(obj, kind, response) {
    if (!chat) {
      if (!streaming || kind === 'response.completed') {
        const output = response?.output;
        validTerminal = response?.status === 'completed' && validResponseId(response.id) && Array.isArray(output) &&
          output.every(item => text(item?.type) && item.error == null && (item.status === undefined || item.status === 'completed')) &&
          output.some(usableResponseOutput);
        state.moveCompleted = validTerminal;
      }
      return;
    }
    if (!trial || !Array.isArray(obj.choices)) return;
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
  let metadata, createdId, terminalId;
  function rememberId(id, created) {
    if (!validResponseId(id)) {
      if (id !== undefined) { invalidFrame = true; state.unconfirmed = true; }
      return;
    }
    id = id.trim();
    if ((createdId && id !== createdId) || terminalId) {
      invalidFrame = true;
      state.unconfirmed = true;
    } else if (created) createdId = id;
    else terminalId = id;
  }
  function commitResponse() {
    if (terminalId && state.completed && !state.error && !invalidFrame && !state.unconfirmed) {
      onResponseId?.(terminalId);
      terminalId = undefined;
    }
  }
  function largeResponse(result) {
    if (!result) { invalidFrame = true; state.unconfirmed = true; return; }
    if (result.created) return rememberId(result.id, true);
    if (result.delta) { state.first ??= now(); return; }
    rememberId(result.id, false);
    state.completed = true;
    state.terminal ??= now();
    state.model = modelId(result.model) ?? state.model;
    state.usage = extractUsage(result.usage, false);
    state.moveCompleted = false;
    validTerminal = false; // A redacted body can prove its ID but never lift a hold.
  }
  function accept(obj, name) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { invalidFrame = true; state.unconfirmed = true; return; }
    if (messages) return messages.accept(obj, name);
    const kind = obj.type ?? name;
    if (chat && streaming && (done || state.chatFinished && obj.choices?.length && onChat)) {
      invalidFrame = true; state.unconfirmed = true;
    }
    if (!chat && streaming && name && name !== kind) { invalidFrame = true; state.unconfirmed = true; return; }
    const response = !chat && streaming ? obj.response : obj;
    inspectTrial(obj, kind, response);
    // Usage reports are snapshots, not patches. Do not mix input counts from
    // a creation frame with an unrelated terminal count.
    if (response?.usage != null || (!chat && kind === 'response.completed')) state.usage = extractUsage(response?.usage, chat);
    if (!chat && (!streaming || kind === 'response.completed')) {
      if (response?.incomplete_details != null) state.error = 'incomplete';
      const hasOutput = Array.isArray(response?.output) && response.output.some(usableResponseOutput);
      const measured = Object.keys(state.usage).length > 0;
      // A terminal event is not itself output. Legacy SSE can signal completion
      // with usage instead of echoing the output already delivered to the client.
      if (!response || (!hasOutput && !measured && !text(response.output_text) && state.first === null &&
          !(validResponseId(response.id) && response.status === 'completed' && Array.isArray(response.output)))) state.unconfirmed = true;
      if (Array.isArray(response?.output) && response.output.some(item =>
        ['incomplete', 'failed', 'cancelled', 'in_progress', 'queued'].includes(item?.status))) state.error = 'incomplete';
    }
    if (chat && Array.isArray(obj.choices) && obj.choices.some(c =>
      chatOutput(streaming ? c?.delta : c?.message) || chatFinishReasons.has(c?.finish_reason))) chatEvidence = true;
    if (obj.error || response?.error || kind === 'error' || kind === 'response.failed') onFailure?.(obj);
    if (!chat && streaming && kind === 'response.created') rememberId(response?.id, true);
    if (!chat && (!streaming || kind === 'response.completed') && response?.status === 'completed') {
      rememberId(response.id, false);
    }
    state.model = observedModel(response?.model) ?? state.model;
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
    if (protocol === 'responses' && raw === '[DONE]' && !name && state.completed) return;
    try { accept(parseEvidence(raw), name); }
    catch { invalidFrame = true; state.unconfirmed = true; }
  }, () => { invalidFrame = true; state.unconfirmed = true; }, protocol === 'responses' ? largeResponse : null);
  return {
    push(chunk) {
      if (streaming) pushEvent.push(chunk);
      else if (metadata) metadata.push(chunk);
      else if (json && size <= jsonLimit) {
        size += chunk.length;
        if (size <= jsonLimit) parts.push(Buffer.from(chunk));
        else {
          if (protocol === 'responses') {
            metadata = terminalMetadata();
            for (const part of parts) metadata.push(part);
            metadata.push(chunk);
          }
          parts = [];
        }
      }
    },
    end() {
      if (streaming) pushEvent.end();
      if (metadata) largeResponse(metadata.finish(false));
      if (json && size <= jsonLimit) {
        try {
          const bytes = Buffer.concat(parts, size);
          accept(parseEvidence(bytes));
        } catch { state.error ??= 'invalid_response'; }
      }
      parts = [];
      // Unreadable representations and empty Chat trailers cannot establish completion.
      if (invalidFrame || chat && !chatEvidence) state.unconfirmed = true;
      if (!state.completed && !invalidFrame && (streaming || json && size <= jsonLimit)) state.error ??= 'incomplete';
      if (trial && chat) {
        validTerminal = (!streaming || done) && chatChoices.size === trial.choices && chatChoices.size > 0 &&
          [...chatChoices.values()].every(choice => choice.finished && choice.output);
      }
      if (trial) state.trialCompleted = (messages ? messages.trialComplete() : validTerminal) && !invalidFrame && !state.unconfirmed && !state.error;
      commitResponse();
    },
    commitResponse,
    state,
    result() {
      return state.completed && Object.keys(state.usage).length ? { completed: true, usage: { ...state.usage } } : { completed: state.completed };
    },
  };
}

// Preserve the legacy management-probe API.
export const inspectResponsesSse = () => observeBody('responses', 'text/event-stream');
