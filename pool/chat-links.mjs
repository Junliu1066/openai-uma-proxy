import {createHmac,randomBytes} from 'node:crypto';

// Scope evidence to one gateway credential. Never persist message text, tool
// arguments or raw call IDs. An inferred chain is not a client session ID.
const mac = (auth,kind) => createHmac('sha256',auth).update('chat-link/v1/'+kind+'\0');
const key = (auth,kind,value) => mac(auth,kind).update(value).digest('hex');
const toolKey = (auth,id) => typeof id==='string' && id && id.length<=512 ? key(auth,'tool',id) : null;
// Match the persistent link store's capacity. 128 limits one parallel
// assistant batch, not the sum of all batches in a conversation.
const historyLimit = 4096;
function previous(auth,messages) {
  // Never ignore an orphaned result or filter an unknown call out of a batch.
  const tools = new Set();
  for (const message of messages) {
    if (message?.role === 'tool') tools.add(toolKey(auth,message.tool_call_id));
    if (message?.role === 'function' || message?.function_call) tools.add(null);
    if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 128) return {source:'tool',keys:[null]};
    if (Array.isArray(message?.tool_calls)) for (const call of message.tool_calls) {
      tools.add(toolKey(auth,call?.id));
      if (tools.size > historyLimit) return {source:'tool',keys:[null]};
    }
    if (tools.size > historyLimit) return {source:'tool',keys:[null]};
  }
  if (tools.size) return {source:'tool',keys:[...tools]};
  for (let i=messages.length-1;i>=0;i--) {
    const m=messages[i];
    if (m?.role!=='assistant') continue;
    const text=typeof m.content==='string' ? m.content :
      Array.isArray(m.content) && m.content.length===1 && m.content[0]?.type==='text' ? m.content[0].text : null;
    return {source:'reply',keys:typeof text==='string' && text.trim() ? [key(auth,'reply',text)] : []};
  }
  return {source:'seed',keys:[]};
}

// A complete inline transcript can travel with the request. Only the latest
// assistant turn is useful for affinity after an earlier account migration.
function inlineHistory(auth,messages,standaloneMessage,recoverable) {
  // Compaction can put the result of an earlier call after a later batch.
  // Retain the parent for every unanswered call, including all its siblings.
  const pending = new Map();
  const seen = new Set();
  const concurrent = new Set();
  let latest, originalTask = false, sawAssistant = false;
  const only = (obj,fields) => Object.keys(obj).every(field=>fields.includes(field));
  for (const message of messages) {
    // Recovery is narrower than normal affinity: require inline text, not media
    // URLs, and an original user turn before any assistant or tool exchange.
    if (recoverable) {
      const content = message?.content;
      const parts = Array.isArray(content) && content.every(p => ['text','input_text','output_text'].includes(p?.type) && typeof p.text === 'string');
      const hasText = typeof content === 'string' ? Boolean(content.trim()) : parts && content.some(p => p.text.trim());
      if (message?.role === 'user' && !sawAssistant && hasText) originalTask = true;
      if (message?.role === 'assistant') sawAssistant = true;
      if (!(typeof content === 'string' || parts || (content == null && message?.role === 'assistant' && message.tool_calls?.length)) ||
          (message?.role === 'assistant' && !message.tool_calls?.length && !hasText)) recoverable = false;
    }
    if (message?.role === 'tool') {
      if (!only(message,['role','tool_call_id','content','name']) ||
          !standaloneMessage({role:'user',content:message.content}) ||
          !pending.delete(message.tool_call_id)) return;
      continue;
    }
    // Only plain assistant reasoning is inline; signatures, objects and unknown
    // fields still take the conservative path. Do not change the forwarded body.
    let plain = message;
    if (message?.role === 'assistant') {
      const { reasoning_content, reasoning, reasoning_text, ...rest } = message;
      if ([reasoning_content, reasoning, reasoning_text].some(value => value != null && typeof value !== 'string')) return;
      plain = rest;
    }
    if (!message?.tool_calls?.length) {
      if (!standaloneMessage(plain)) return;
      // A progress message between parallel results is not a new affinity anchor.
      if (pending.size && !(typeof plain.content === 'string' || plain.content.every(p=>['text','input_text','output_text'].includes(p.type)))) return;
      if (!pending.size && message.role === 'assistant') latest = message;
      continue;
    }
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls) || message.tool_calls.length > 128 ||
        !only(plain,['role','content','name','tool_calls']) ||
        !standaloneMessage({role:'assistant',content:message.content ?? ''})) return;
    // Interleaved calls that close together still have to agree on their
    // task. Once the group is closed a later independent batch starts fresh.
    if (!pending.size) concurrent.clear();
    concurrent.add(message);
    latest = message;
    for (const call of message.tool_calls) {
      if (call?.type !== 'function' || !only(call,['id','type','function','index']) ||
          (call.index !== undefined && !Number.isInteger(call.index)) ||
          !call.function || !only(call.function,['name','arguments']) ||
          typeof call.function.name !== 'string' || !call.function.name ||
          typeof call.function.arguments !== 'string' || typeof call.id !== 'string' ||
          !call.id || call.id.length > 512 || seen.has(call.id) || seen.size >= historyLimit) return;
      seen.add(call.id);
      pending.set(call.id, message);
    }
  }
  // Incomplete batches need owner proof for every sibling, including siblings
  // already answered. Completed older batches do not supply current references.
  if (pending.size) return previous(auth, [...new Set(pending.values())]);
  const recovery = Boolean(recoverable && originalTask && sawAssistant);
  const anchors = latest?.tool_calls?.length ? [...concurrent] : [latest];
  if (seen.size || recovery) return { ...previous(auth, anchors), portable: seen.size > 0, recovery,
    inlineBatch: Boolean(recoverable && seen.size && messages.at(-1)?.role === 'tool') };
}

export function chatLinks(auth,messages,standaloneMessage,{recoverable=false, pooled=true}={}) {
  const inline = standaloneMessage ? inlineHistory(auth,messages,standaloneMessage,recoverable) : null;
  // Fixed-account calls only gain portability for a fully validated recovery;
  // otherwise keep the original all-references owner check.
  const prior = (pooled || inline?.recovery ? inline : null) ?? previous(auth,messages);
  let source='seed';
  return {
    get source(){return source;},
    portable:Boolean(prior.portable),
    recovery:Boolean(prior.recovery),
    inlineBatch:Boolean(prior.inlineBatch),
    hasToolLinks:prior.source === 'tool',
    get toolContinuation(){return !prior.portable && prior.source === 'tool';},
    owners(store) { return prior.keys.map(k => store.get('link', k)); },
    resolve(store) {
      if (!prior.keys.length) return;
      const matches=prior.keys.map(k=>store.get('link',k)?.task);
      if (!matches[0] || !matches.every(id=>id===matches[0])) return;
      if (!store.get('task',matches[0])) return;
      source=prior.source;
      return matches[0];
    },
    observe(store,currentTask,account,onTask,owner = null, stage = commit => commit()) {
      const hash=mac(auth,'reply'), tools=new Set();
      let hasText=false, done=false;
      return (obj,streaming)=>{
        if (done || !obj?.choices?.length) return;
        const choice=obj.choices[0];
        if (obj.choices.length!==1 || (choice?.index ?? 0)!==0 || obj.error) {done=true;return;}
        const delta=streaming ? choice.delta : choice.message;
        if (typeof delta?.content==='string') {
          hash.update(delta.content);
          hasText ||= Boolean(delta.content.trim());
        }
        if (Array.isArray(delta?.tool_calls)) for (const call of delta.tool_calls) {
          const id=toolKey(auth,call?.id);
          if (id) tools.add(id);
          if (tools.size>128) {done=true;return;}
        }
        if (!choice.finish_reason) return;
        done=true;
        const keys=choice.finish_reason==='tool_calls' ? [...tools] :
          choice.finish_reason==='stop' && hasText ? [hash.digest('hex')] : [];
        if (keys.length) stage(() => commit(keys));
      };
      // Only hashes are retained while the gateway waits for the final outcome.
      function commit(keys) {
        const task=currentTask || randomBytes(32).toString('hex');
        try {
          store.atomic(()=>{
            // A late reply must not move an already migrated task back.
            if (!store.get('task',task)) store.put('task',task,task,account,owner);
            for (const k of keys) {
              const old=store.get('link',k);
              // A repeated reply belonging to distinct chats is ambiguous.
              if (old && !old.owner) continue; // Preserve legacy evidence and permanent tombstones.
              if (old && (old.task !== task || old.account !== account || old.owner !== owner)) store.markAmbiguousLink(k);
              else store.put('link',k,task,account,owner);
            }
          });
          onTask(task);
        } catch { console.warn('无法保存对话关联，后续请求将按已有账号策略处理。'); }
      }
    }
  };
}
