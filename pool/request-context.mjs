import { createHmac } from 'node:crypto';
import { validId } from './account-catalog.mjs';
import { chatLinks } from './chat-links.mjs';
import { modelId, requestModel } from './observe.mjs';

const requestLimit = 16 * 1024 * 1024;
const errorMessages = {
  invalid_key: '本地网关未接受此密钥。请核对客户端的 API 地址和该入口签发的密钥。',
  invalid_key_or_disabled_account: '密钥无效或绑定账号已停用。请检查本地接入配置。',
  upstream_header_timeout: '等待账号实例返回响应头超时。此请求可能已送达，网关没有因超时重发。',
  bound_account_unavailable: '与本地账号实例的连接失败。请检查该实例的运行状态。',
  rate_limited: '上游限流，等待期结束后由后续请求再试。请按 Retry-After 重试。',
};

export function respond(res, status, code, message = errorMessages[code] ?? code) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code, message } }));
}

export function clientKey(id, backendKey) {
  return `pool.${id}.${createHmac('sha256', backendKey).update(`uma-codex-pool/v1/${id}`).digest('hex')}`;
}

const requestHeaders = ['accept', 'x-session-id', 'session_id', 'x-client-request-id'];
const responseHeaders = ['content-type', 'content-encoding', 'retry-after', 'x-request-id'];
const codexRequestHeaders = [...requestHeaders, 'originator', 'user-agent', 'version', 'session-id',
  'thread-id', 'conversation_id', 'x-codex-window-id', 'x-codex-turn-state', 'x-codex-turn-metadata',
  'x-codex-beta-features', 'x-codex-routing-hint'];
const codexResponseHeaders = [...responseHeaders, 'x-codex-turn-state', 'x-models-etag',
  'x-codex-safety-buffering-enabled', 'x-codex-safety-buffering-faster-model'];

function endToEndHeaders(source, names) {
  const local = new Set((source.connection ?? '').toLowerCase().split(',').map(name => name.trim()));
  return Object.fromEntries(names.filter(name => typeof source[name] === 'string' && !local.has(name))
    .map(name => [name, source[name]]));
}

export const upstreamHeaders = (source, responses) => endToEndHeaders(source, responses ? codexResponseHeaders : responseHeaders);
export const digest = (auth, kind, value) => createHmac('sha256', auth).update('uma/'+kind+'/v1/').update(value).digest('hex');
const identifier = value => typeof value === 'string' && value.trim() || undefined;

// Unknown/vendor options cannot be presumed portable across identity changes.
const chatFields = new Set(['model','messages','temperature','top_p','max_tokens','max_completion_tokens',
  'stream','stream_options','stop','n','presence_penalty','frequency_penalty','logit_bias','logprobs',
  'top_logprobs','response_format','seed','tools','tool_choice','parallel_tool_calls','user','service_tier',
  'metadata','reasoning_effort','verbosity','prompt_cache_key','prompt_cache_retention','store','background']);
const only = (value, keys) => value && Object.keys(value).every(k => keys.includes(k));
function inlinePart(part) {
  if (['input_text','output_text','text'].includes(part?.type)) return typeof part.text === 'string' && only(part,['type','text']);
  if (part?.type === 'input_image') return only(part,['type','image_url','detail']) && /^(?:data:image\/|https?:\/\/)/i.test(part.image_url);
  if (part?.type === 'image_url') return only(part,['type','image_url']) && only(part.image_url,['url','detail']) && /^(?:data:image\/|https?:\/\/)/i.test(part.image_url.url);
  if (part?.type === 'input_audio') return only(part,['type','input_audio']) && only(part.input_audio,['format','data']) && typeof part.input_audio.data === 'string';
  if (part?.type === 'input_file') return only(part,['type','filename','file_data','file_url']) && (typeof part.file_data === 'string' || /^https?:\/\//i.test(part.file_url));
  if (part?.type === 'file') return only(part,['type','file']) && only(part.file,['filename','file_data']) && typeof part.file.file_data === 'string';
  return false;
}
const standaloneMessage = item => ['user','assistant','system','developer'].includes(item?.role) &&
  (!item.type || item.type === 'message') && only(item,['role','type','name','content']) &&
  (typeof item.content === 'string' || (Array.isArray(item.content) && item.content.every(inlinePart)));

function sessionRoute(headers, body, auth, responses, pooled, hasTurnState) {
  if (!body) return { body };
  let payload;
  try { payload = JSON.parse(body); } catch { return { body }; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { body };
  const conversation = identifier(payload.conversation?.id) || identifier(payload.conversation);
  const sessionId = [headers['thread-id'], headers.conversation_id, conversation, headers['session-id'],
    headers.session_id, headers['x-session-id'], headers['x-session-affinity']].map(identifier).find(Boolean);
  const identity = sessionId || identifier(payload.prompt_cache_key);
  const session = identity && digest(auth,'session',identity);
  const previous = responses && identifier(payload.previous_response_id);
  const parent = previous && digest(auth,'response',previous);
  const standaloneInput = typeof payload.input === 'string' || (Array.isArray(payload.input) && payload.input.every(standaloneMessage));
  const resourceTool = Array.isArray(payload.tools) && payload.tools.some(tool =>
    (tool?.type === 'code_interpreter' && (typeof tool.container === 'string' || tool.container?.file_ids?.length)) ||
    (tool?.type === 'file_search' && tool.vector_store_ids?.length));
  const remoteState = Boolean(hasTurnState || payload.conversation || payload.encrypted_content ||
    (!responses && payload.previous_response_id) || resourceTool);
  const canMoveHistory = pooled && !remoteState && !payload.background;
  const hostedTools = Array.isArray(payload.tools) && payload.tools.some(tool =>
    ['mcp','computer','computer_use_preview','code_interpreter','image_generation'].includes(tool?.type));
  const fn = tool => tool?.type === 'function' && only(tool,['type','function']) && typeof tool.function?.name === 'string';
  const choice = payload.tool_choice;
  const recoverable = !responses && !remoteState && !payload.background && (payload.n ?? 1) === 1 &&
    Object.keys(payload).every(field=>chatFields.has(field)) && (payload.tools == null || (Array.isArray(payload.tools) &&
      payload.tools.every(t=>fn(t) && only(t.function,['name','description','parameters','strict'])))) &&
    (choice == null || ['none','auto','required'].includes(choice) || (fn(choice) && only(choice.function,['name'])));
  const links = !responses && Array.isArray(payload.messages)
    ? chatLinks(auth,payload.messages,(canMoveHistory || recoverable) ? standaloneMessage : undefined,{recoverable,pooled}) : null;
  const opaque = remoteState || (responses ? payload.input != null && !standaloneInput :
    Boolean(links && !links.portable && !payload.messages.every(standaloneMessage)));
  const pinned = Boolean(parent || opaque || payload.background || (responses && sessionId && !standaloneInput));
  if (session && !Object.hasOwn(payload,'prompt_cache_key') &&
      (!responses || (pooled && payload.input != null && !parent))) {
    const start = body.indexOf(123)+1;
    const field = Buffer.from('"prompt_cache_key":"' + session + '"' + (Object.keys(payload).length ? ',' : ''));
    body = Buffer.concat([body.subarray(0,start),field,body.subarray(start)]);
  }
  return {body,session,parent,links,choices:payload.n ?? 1,singleChoice:(payload.n ?? 1) === 1,explicit:Boolean(sessionId),model:modelId(payload.model),pinned,hostedTools,opaque};
}

async function readBody(req, res) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return respond(res, 415, 'json_required');
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > requestLimit) {
        res.setHeader('connection', 'close');
        return respond(res, 413, 'request_too_large');
      }
      chunks.push(chunk);
    }
  } catch { return; }
  return Buffer.concat(chunks, size);
}

function specialRoute(res, body, images, refs, toolKey) {
  let input;
  try { input = JSON.parse(body); }
  catch { return respond(res,400,images ? 'invalid_json' : 'invalid_messages'); }
  if (images) {
    if (!['gpt-image-2.6','gpt-image-2.6-flare','gpt-image-2.6-sunburst'].includes(input?.model))
      return respond(res,400,'unsupported_image_model');
    if (typeof input.prompt !== 'string' || !input.prompt.trim()) return respond(res,400,'invalid_prompt');
    if (input.stream !== undefined && input.stream !== false) return respond(res,400,'image_stream_unsupported');
    // Normalize duplicate keys so the model used for routing matches execution.
    body = Buffer.from(JSON.stringify(input));
  } else {
    if (!Array.isArray(input?.messages)) return respond(res,400,'invalid_messages');
    for (const entry of input.messages) {
      if (!Array.isArray(entry?.content)) continue;
      for (const block of entry.content) {
        if (!['tool_use','tool_result'].includes(block?.type)) continue;
        const ref = block.type === 'tool_use' ? block.id : block.tool_use_id;
        if (typeof ref !== 'string' || !ref || ref.length > 512) return respond(res,400,'invalid_tool_reference');
        refs.add(toolKey(ref));
        if (refs.size > 128) return respond(res,400,'too_many_tool_references');
      }
    }
  }
  return {body, model:requestModel(body, input)};
}

export async function parseRequest(req, res, { authorizeKey, poolAuthorize, connectExecutor, accounts, backendKey }) {
  const ownHost = req.socket.localPort === 80 ? '127.0.0.1' : `127.0.0.1:${req.socket.localPort}`;
  const localHost = authorizeKey || poolAuthorize
    ? req.socket.remoteAddress === '127.0.0.1' && req.headers.host === ownHost
    : ['127.0.0.1', 'localhost'].includes(req.headers.host?.replace(/:\d+$/, ''));
  if (!localHost || req.headers.origin !== undefined) return respond(res, 403, 'local_client_required');
  const catalogVersion = req.method === 'GET' && /^\/v1\/models\?client_version=(\d+\.\d+\.\d+)$/.exec(req.url)?.[1];
  const catalogAlias = req.method === 'GET' && req.url === '/v1/models/catalog/codex';
  const messages = req.method === 'POST' && ['/v1/messages','/v1/messages?beta=true'].includes(req.url);
  const path = messages ? '/v1/messages' : catalogVersion || catalogAlias ? '/v1/models' : req.url;
  const upstreamPath = catalogVersion || catalogAlias ? `/v1/models?client_version=${catalogVersion || '0.153.4'}` : req.url;
  const listModels = req.method === 'GET' && path === '/v1/models';
  const images = req.method === 'POST' && path === '/v1/images/generations';
  const responses = path === '/v1/responses';
  const generate = images || messages || req.method === 'POST' && (responses || path === '/v1/chat/completions');
  if (!listModels && !generate) return respond(res, 404, 'route_not_found');
  const auth = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (!auth) return respond(res, 401, 'invalid_key');
  let id, pooled;
  try {
    pooled = poolAuthorize?.(auth) === true;
    if (messages && (pooled || !authorizeKey)) return respond(res, 401, 'invalid_key');
    if (!pooled) id = authorizeKey ? authorizeKey(auth, path) : /^pool\.([^.]+)\.[a-f0-9]{64}$/.exec(auth)?.[1];
  } catch { return respond(res, 503, 'key_registry_unavailable'); }
  if (!pooled && !validId(id)) return respond(res, 401, 'invalid_key');
  if (messages && !connectExecutor) return respond(res, 503, 'bound_account_unavailable');
  const body = generate ? await readBody(req, res) : undefined;
  if (generate && !body) return;
  const headers = endToEndHeaders(req.headers, messages ? ['accept', 'anthropic-version', 'anthropic-beta'] : [...(responses ? codexRequestHeaders : requestHeaders), 'x-session-affinity']);
  // Rotating fixed credentials share one local instance's binding namespace.
  let scope = auth;
  if (!pooled) {
    try { scope = clientKey(id, backendKey(id, accounts().find(row => row.id === id)?.port)); }
    catch { /* Readiness is checked before fixed dispatch. */ }
  }
  const routingHeaders = !responses && pooled
    ? { ...headers, ...endToEndHeaders(req.headers, ['thread-id','session-id','conversation_id']) } : headers;
  const messageRefs = new Set();
  const messageToolKey = value => digest(scope,'messages-tool',value);
  const route = messages || images ? specialRoute(res, body, images, messageRefs, messageToolKey)
    : sessionRoute(routingHeaders, body, scope, responses, pooled, Boolean(req.headers['x-codex-turn-state']));
  if (!route) return;
  delete headers['x-session-affinity'];
  const model = route.model === auth ? null : route.model ?? null;
  const protocol = images ? 'images' : messages ? 'messages' : responses ? 'responses' : 'chat_completions';
  return { path, upstreamPath, generate, messages, images, responses, protocol, auth, id, pooled,
    scope, headers, messageRefs, messageToolKey, route, body: route.body, model };
}
