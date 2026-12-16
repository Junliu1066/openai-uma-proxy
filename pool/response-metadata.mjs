// Fallback for a Responses terminal object larger than the telemetry buffer.
// Keep a bounded JSON skeleton, not the output. Never use it as evidence for
// lifting a recovery hold: a redacted string is not a validated model answer.
const maxSkeleton = 128 * 1024;
const maxString = 1024;
const bodyFields = new Set(['text','arguments','input','result','output_text','content','code','data','output','encrypted_content','delta','instructions']);
const utf8 = new TextDecoder('utf-8', {fatal:true});

// Native parsing validates the grammar but silently keeps the last duplicate.
// Compare decoded member names within each object, including escaped spellings.
// Only already bounded frames and error documents enter this path.
export function parseEvidence(bytes) {
  const raw = typeof bytes === 'string' ? bytes : utf8.decode(bytes);
  const value = JSON.parse(raw);
  const scopes = [];
  const tokens = /"(?:[^"\\]|\\.)*"|[{}]/g;
  for (let match; (match = tokens.exec(raw));) {
    const token = match[0];
    if (token === '{') scopes.push(new Set());
    else if (token === '}') scopes.pop();
    else {
      let end = tokens.lastIndex;
      while (end < raw.length && /[ \t\r\n]/.test(raw[end])) end++;
      if (raw[end] !== ':') continue;
      const keys = scopes.at(-1), name = JSON.parse(token);
      if (keys.has(name)) throw new SyntaxError('Duplicate JSON key');
      keys.add(name);
    }
  }
  return value;
}

export function terminalMetadata() {
  const decoder = new TextDecoder('utf-8', {fatal:true});
  const objects = [];
  let skeleton = '', token = '', key = null, candidate = null;
  let quoted = false, escaped = false, discard = false, hex = 0, invalid = false;

  function consume(text) {
    for (const c of text) {
      if (quoted) {
        if (hex) {
          if (!/[a-f0-9]/i.test(c)) return invalid = true;
          hex--;
        } else if (escaped) {
          if (c === 'u') hex = 4;
          else if (!'"\\/bfnrt'.includes(c)) return invalid = true;
          escaped = false;
        } else if (c === '\\') escaped = true;
        else if (c === '"') {
          quoted = false;
          candidate = discard ? null : token + '"';
          skeleton += candidate ?? '""';
          token = ''; key = null;
          continue;
        } else if (c < ' ') return invalid = true;
        if (!discard) {
          token += c;
          if (token.length > maxString) {
            if (!bodyFields.has(key)) return invalid = true;
            discard = true;
          }
        }
        continue;
      }
      if (skeleton.length > maxSkeleton) return invalid = true;
      if (c === '"') { quoted = true; token = c; discard = false; candidate = null; continue; }
      if (c === ':') {
        // JSON.parse alone would silently accept conflicting last-writer IDs.
        const keys = objects.at(-1);
        if (!keys || !candidate) return invalid = true;
        key = JSON.parse(candidate);
        if (keys.has(key)) return invalid = true;
        keys.add(key);
      } else if (!/[ \r\n\t]/.test(c)) {
        key = null;
        if (c === '{' || c === '[') {
          if (objects.length >= 128) return invalid = true;
          objects.push(c === '{' ? new Set() : null);
        } else if (c === '}' || c === ']') objects.pop();
      }
      if (!/[ \r\n\t]/.test(c)) candidate = null;
      skeleton += c;
    }
  }
  return {
    push(bytes) {
      if (!invalid) try { consume(decoder.decode(bytes, {stream:true})); } catch { invalid = true; }
    },
    finish(streaming, event) {
      if (invalid || quoted || objects.length || skeleton.length > maxSkeleton) return;
      try {
        decoder.decode();
        const envelope = JSON.parse(skeleton);
        const kind = envelope.type ?? event;
        if (streaming && event && event !== kind) return;
        const response = streaming ? envelope.response : envelope;
        if (envelope.error != null || response?.error != null || response?.incomplete_details != null) return;
        if (streaming && kind === 'response.created' && typeof response?.id === 'string' &&
            response.id.trim() && response.id.length <= 512 && [undefined,'in_progress','queued'].includes(response.status)) {
          return {created:true, id:response.id.trim()};
        }
        if (streaming && ['response.output_text.delta','response.refusal.delta','response.function_call_arguments.delta'].includes(kind) &&
            typeof envelope.delta === 'string' && response == null) return {delta:true};
        if (streaming && kind !== 'response.completed') return;
        if (response?.status !== 'completed' ||
            typeof response.id !== 'string' || !response.id.trim() || response.id.length > 512 ||
            !Array.isArray(response.output) || response.output.some(i => !i?.type || (i.status != null && i.status !== 'completed'))) return;
        return {id:response.id.trim(), usage:response.usage, model:response.model};
      } catch { return; }
    },
  };
}
