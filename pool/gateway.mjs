import { teamFastBody } from './team-fast.mjs';
import { chatLinks } from './chat-links.mjs';
import { taskBindings } from './task-bindings.mjs';
import { quotaAvailability } from './quota-availability.mjs';
import { tagPolicy } from './tags.mjs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, lstatSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogRevision, readAccounts, routingIdentity, validId } from './accounts.mjs';
import { observeBody, isResponsesSse, modelId, requestModel } from './observe.mjs';
import { createHealth, failureOf } from './health.mjs';
import { createPolicy } from './policy.mjs';
import { createQualityProbe, createQualityMonitor } from './quality.mjs';
import { startRecovery } from './recovery.mjs';

// Never log callback errors: their messages may contain private storage details.
const reportTelemetryError = () => console.warn('网关统计回调失败');

const rootDir = fileURLToPath(new URL('../.pool-state', import.meta.url));
const keyPattern = /^[a-f0-9]{64}$/;
const requestLimit = 16 * 1024 * 1024;
const errorBodyLimit = 64 * 1024;
const failureLimit = 3;

// Read only a bounded prefix before deciding whether a rejected request can be retried.
// For longer errors the caller forwards the prefix followed by the unread stream.
async function readErrorBody(incoming) {
  const chunks = [];
  let size = 0;
  for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > errorBodyLimit) break;
  }
  return Buffer.concat(chunks, size);
}

function privateDir(path) {
  const s = lstatSync(path);
  if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o777) !== 0o700) throw new Error('账号目录权限无效');
}

export function readBackendKey(root, id) {
  if (!validId(id)) throw new Error('无效账号别名');
  privateDir(root);
  privateDir(join(root, 'accounts'));
  privateDir(join(root, 'accounts', id));
  const fd = openSync(join(root, 'accounts', id, 'client.key'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid() || (s.mode & 0o777) !== 0o600 || s.size > 65) throw new Error('账号密钥文件无效');
    const key = readFileSync(fd, 'utf8').trim();
    if (!keyPattern.test(key)) throw new Error('账号密钥格式无效');
    return key;
  } finally { closeSync(fd); }
}

export function clientKey(id, backendKey) {
  return `pool.${id}.${createHmac('sha256', backendKey).update(`uma-codex-pool/v1/${id}`).digest('hex')}`;
}

const errorMessages = {
  invalid_key: '本地网关未接受此密钥。请核对客户端的 API 地址和该入口签发的密钥。',
  invalid_key_or_disabled_account: '密钥无效或绑定账号已停用。请检查本地接入配置。',
  upstream_header_timeout: '等待账号实例返回响应头超时。此请求可能已送达，网关没有因超时重发。',
  bound_account_unavailable: '与本地账号实例的连接失败。请检查该实例的运行状态。',
  rate_limited: '上游限流，等待期结束后由后续请求再试。请按 Retry-After 重试。',
};

function respond(res, status, code, message = errorMessages[code] ?? code) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code, message } }));
}

export { inspectResponsesSse, isResponsesSse } from './observe.mjs';

const validPort = port => Number.isInteger(port) && port >= 18400 && port <= 19499;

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

const digest = (auth, kind, value) => createHmac('sha256',auth).update('uma/'+kind+'/v1/').update(value).digest('hex');
const identifier = value => typeof value === 'string' && value.trim() || undefined;

// Only stateless Chat options can cross an identity boundary. Unknown/vendor
// options keep the old routing path rather than guessing what state they refer to.
const chatFields = new Set(['model','messages','temperature','top_p','max_tokens','max_completion_tokens',
  'stream','stream_options','stop','n','presence_penalty','frequency_penalty','logit_bias','logprobs',
  'top_logprobs','response_format','seed','tools','tool_choice','parallel_tool_calls','user','service_tier',
  'metadata','reasoning_effort','verbosity','prompt_cache_key','prompt_cache_retention','store','background']);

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
  // Only self-contained messages and completed inline function exchanges can move.
  const only = (value, keys) => value && Object.keys(value).every(k=>keys.includes(k));
  const inlinePart = part => {
    if (['input_text','output_text','text'].includes(part?.type)) return typeof part.text === 'string' && only(part,['type','text']);
    if (part?.type === 'input_image') return only(part,['type','image_url','detail']) && /^(?:data:image\/|https?:\/\/)/i.test(part.image_url);
    if (part?.type === 'image_url') return only(part,['type','image_url']) && only(part.image_url,['url','detail']) && /^(?:data:image\/|https?:\/\/)/i.test(part.image_url.url);
    if (part?.type === 'input_audio') return only(part,['type','input_audio']) && only(part.input_audio,['format','data']) && typeof part.input_audio.data === 'string';
    if (part?.type === 'input_file') return only(part,['type','filename','file_data','file_url']) && (typeof part.file_data === 'string' || /^https?:\/\//i.test(part.file_url));
    if (part?.type === 'file') return only(part,['type','file']) && only(part.file,['filename','file_data']) && typeof part.file.file_data === 'string';
    return false;
  };
  const standaloneMessage = item => ['user','assistant','system','developer'].includes(item?.role) &&
    (!item.type || item.type === 'message') && only(item,['role','type','name','content']) &&
    (typeof item.content === 'string' || (Array.isArray(item.content) && item.content.every(inlinePart)));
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

function qualityFromEnv() {
  try { return JSON.parse(process.env.UMA_QUALITY_CONFIG ?? 'null'); } catch { return null; }
}

export function gateway({
  root = rootDir, accounts = () => readAccounts(root), backendKey = id => readBackendKey(root, id),
  authorizeKey, connectExecutor, poolAuthorize, poolAvailable = () => true, allowFailover = () => false,
  onFailover = () => {}, onResult = () => {}, observeUsage = false, onRequest,
  responseHeaderTimeoutMs = 120_000, rateRetryMaxWaitMs = 10_000, rateRetryMarginMs = 50,
  now = Date.now, health = createHealth({ root, now }),
  identity = id => routingIdentity(root, id), policy = createPolicy({ root, now }), quotaHint = () => null, quotaForecast = () => null, persistBindings = false, recoveryConfig, qualityConfig = qualityFromEnv(),
} = {}) {
  const maxConcurrent = Number(process.env.UMA_ACCOUNT_MAX_CONCURRENT ?? 2);
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new Error('UMA_ACCOUNT_MAX_CONCURRENT 必须是正整数');
  const activeCounts = new Map();
  const full = id => (activeCounts.get(id) ?? 0) >= (policy.stateOf(id) === 'observe' ? 1 : maxConcurrent);
  function occupy(id) {
    const freeSlot = policy.observationSlot(id);
    if (!freeSlot) return null;
    activeCounts.set(id, (activeCounts.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return false;
      released = true;
      freeSlot();
      const remaining = activeCounts.get(id) - 1;
      if (remaining) activeCounts.set(id, remaining);
      else activeCounts.delete(id);
      return true;
    };
  }
  const availability = persistBindings ? quotaAvailability(root) : null;
  function headroom(row, saved) {
    if (saved?.blocked === true) return 0;
    try {
      const hint = quotaHint(row);
      if (saved?.blocked === false && hint === 0) return null; // Another process confirmed recovery.
      if (Number.isFinite(hint) && hint >= 0 && hint <= 100) return hint;
    } catch { /* Optional, read-only metadata. */ }
    return null;
  }
  function quotaHold(row, owner, snapshot = availability?.snapshot({ details: true })) {
    const saved = snapshot?.get(row.id)?.get(owner);
    return headroom(row, saved) === 0 ? saved ?? {} : null;
  }
  function respondQuota(res, holds, message) {
    const at = now();
    const earliest = Math.min(...holds.map(hold => hold.retryAt > at ? hold.retryAt : Infinity));
    if (Number.isFinite(earliest)) res.setHeader('retry-after', Math.ceil((earliest - at) / 1000));
    return respond(res, 429, 'quota_exhausted', message);
  }
  // One upstream quota domain. New keys, accounts and session IDs do not reset it.
  const pendingRates = new Set();
  // An official per-account reading already holds that account out of dispatch, so
  // its quota fault must not idle accounts that still have quota. Only a shared
  // limit or an unowned one belongs to the whole domain.
  function domainFaults() {
    const {storageOK, faults} = health.readSnapshot();
    if (storageOK !== true) return null;
    let held;
    function perAccountHeld(fault) {
      if (fault.reason !== 'quota' || !fault.owner || fault.shared || fault.pending || fault.probing) return false;
      // An unreadable quota store keeps the conservative pool-wide restriction.
      if (!held) { try { held = availability?.snapshot() ?? new Map(); } catch { held = new Map(); } }
      return held.get(fault.id)?.get(fault.owner) === true;
    }
    return faults.filter(f => (f.reason === 'quota' || f.reason === 'rate') && !perAccountHeld(f));
  }
  function domainBlocked(res, faults = domainFaults()) {
    if (!faults) {
      respond(res, 503, 'health_store_unavailable', '健康状态暂不可读；请求没有转发。');
      return true;
    }
    if (!faults.length && !pendingRates.size) return false;
    if (faults.length && faults.every(f => Number.isFinite(f.until))) {
      const seconds = Math.ceil((Math.max(...faults.map(f => f.until)) - now()) / 1000);
      if (seconds > 0) res.setHeader('retry-after', seconds);
    }
    respond(res, 429, 'upstream_domain_limit', '上游限流或额度尚未确认恢复，网关不会换号重试。');
    return true;
  }
  const tags = tagPolicy(root, now);
  function tagAllowsProbe(id) {
    try { return tags.snapshot().allows(id); }
    catch { return false; }
  }
  function probeEligible(id) {
    const row = accounts().find(candidate => candidate.id === id);
    if (!row?.enabled || !validPort(row.port) || !poolAvailable(row) || !policy.permits(id, 'probe') || !tagAllowsProbe(id)) return false;
    const owner = identity(id);
    try { return Boolean(owner) && !quotaHold(row, owner); }
    catch { return false; }
  }
  function reserveProbe({ id, model, path, body }, manual = false) {
    const faults = domainFaults();
    if (!faults || pendingRates.size || faults.some(f => f.pending || !Number.isFinite(f.until) || f.until > now())) return null;
    if (faults.length && (!health.sharedProven() || !faults.some(f => f.id === id && f.probing))) return null;
    if ((!manual && !policy.probeBudget) || !probeEligible(id, model) || full(id)) return null;
    const release = occupy(id);
    if (!release) return null;
    try {
      if (policy.spend({ id, path, body }) || !tags.snapshot().charge(id)) { release(); return null; }
    } catch { release(); return null; }
    return release;
  }
  function reserve(id, model, generate, trial) {
    if (generate && full(id)) return null;
    const settle = trial ? health.beginTrial(id, model) : health.acquire(id, model, generate);
    if (!settle || !generate) return settle;
    const release = occupy(id);
    if (!release) { settle(null, false); return null; }
    return (...args) => { if (release()) return settle(...args); };
  }
  let activeAccount;
  const bindings = taskBindings(persistBindings ? root : null);
  // Only a verified task can share failures across requests. Anonymous calls
  // keep their own count. Include the owner so replacing an account starts fresh.
  const streaks = new Map();
  const retryWindows = new Map();
  function waiting(id, model) {
    const key = JSON.stringify([id, model]);
    const until = retryWindows.get(key);
    if (until > now()) return Math.ceil((until - now()) / 1000);
    retryWindows.delete(key);
    return 0;
  }
  function nextPoolAccount(excluded, preferred, model, generate, pinned = false, hasTask = false, trial = null) {
    const rules = tags.snapshot();
    const ordered = accounts().filter(row =>
      !excluded?.has(row.id) && (!trial || trial.has(row.id)) && validId(row.id) && row.enabled && validPort(row.port) && policy.permits(row.id, 'pool') && poolAvailable(row) && rules.allows(row.id));
    const lookup = generate ? availability?.snapshot({ details: true }) : undefined;
    const hints = new Map(ordered.map(row => [row.id, headroom(row, lookup?.get(row.id)?.get(identity(row.id))) ?? -1]));
    const forecasts = new Map(ordered.map(row => [row.id, quotaForecast(row)]));
    const current = preferred || activeAccount;
    const urgent = id => forecasts.get(id)?.urgent === true;
    const risk = id => urgent(id) || forecasts.get(id)?.risk === true;
    const newTask = hasTask && !preferred;
    const move = !preferred && (newTask ? risk(current) : urgent(current));
    const safer = id => hints.get(id) > 0 && !risk(id);
    // Existing chats outrank soft tag preferences. New chats avoid a window
    // predicted to run out before reset. Unknown readings never force a move.
    const tier = id => {
      if (id === preferred) return 4;
      if ((move || (newTask && !current)) && safer(id)) return 3;
      if (move && id === current) return 2;
      return 1;
    };
    const timed = ordered.filter(row => row.id !== current && hints.get(row.id) !== 0)
      .every(row => Number.isFinite(forecasts.get(row.id)?.ms));
    ordered.sort((a,b) => tier(b.id)-tier(a.id) || rules.rank(b.id)-rules.rank(a.id) ||
      Number(b.id===activeAccount)-Number(a.id===activeAccount) ||
      (timed ? (forecasts.get(b.id)?.ms ?? 0)-(forecasts.get(a.id)?.ms ?? 0) : 0) ||
      hints.get(b.id)-hints.get(a.id));
    function reason(id) {
      if (id === current) return hints.get(id) >= 0 && hints.get(id) <= 20 ? 'warning' : preferred ? 'stay' : 'default';
      if (!current) return 'new';
      if (hints.get(current) === 0) return 'empty';
      if (move && safer(id)) return 'reserve';
      return preferred ? 'unavailable' : 'new';
    }
    for (const row of ordered) {
      if (generate && waiting(row.id, model)) continue;
      if ((generate && hints.get(row.id) === 0) || (pinned && preferred && row.id !== preferred)) continue;
      let key;
      try { key = backendKey(row.id, row.port); }
      catch { continue; }
      const owner = identity(row.id);
      const settle = reserve(row.id, model, generate, trial);
      if (settle) return { row, key, settle, owner, reason: reason(row.id) };
    }
  }

  const server = createServer(async (req, res) => {
    const at = Date.now(), start = performance.now();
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
    const generate = messages || req.method === 'POST' && (path === '/v1/responses' || path === '/v1/chat/completions');
    if (!listModels && !generate) return respond(res, 404, 'route_not_found');
    const auth = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!auth) return respond(res, 401, 'invalid_key');
    const legacy = !authorizeKey && /^pool\.([^.]+)\.[a-f0-9]{64}$/.exec(auth);
    let id, pooled;
    try {
      pooled = poolAuthorize?.(auth) === true;
      if (messages && (pooled || !authorizeKey)) return respond(res, 401, 'invalid_key');
      if (!pooled) id = authorizeKey ? authorizeKey(auth, path) : legacy?.[1];
    } catch { return respond(res, 503, 'key_registry_unavailable'); }
    if (!pooled && !validId(id)) return respond(res, 401, 'invalid_key');
    if (messages && !connectExecutor) return respond(res, 503, 'bound_account_unavailable');
    let body;
    if (req.method === 'POST') {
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
      body = Buffer.concat(chunks, size);
    }
    const responses = path === '/v1/responses';
    const headers = endToEndHeaders(req.headers, messages ? ['accept', 'anthropic-version', 'anthropic-beta'] : [...(responses ? codexRequestHeaders : requestHeaders), 'x-session-affinity']);
    // Rotating launch credentials authenticate the same fixed account. Scope
    // its bindings to the local instance key shared by those credentials.
    let fixedScope;
    if (!pooled) {
      try { fixedScope = clientKey(id, backendKey(id, accounts().find(row => row.id === id)?.port)); }
      catch { /* Account readiness is checked before fixed dispatch. */ }
    }
    const scope = fixedScope ?? auth;
    const route = messages ? {body, model:requestModel(body)} :
      sessionRoute(headers, body, scope, responses, pooled, Boolean(req.headers['x-codex-turn-state']));
    const messageRefs = new Set();
    const messageToolKey = value => digest(scope,'messages-tool',value);
    if (messages) {
      let input;
      try { input = JSON.parse(body).messages; } catch { /* Invalid body is rejected below. */ }
      if (!Array.isArray(input)) return respond(res,400,'invalid_messages');
      for (const entry of input) if (Array.isArray(entry?.content)) for (const block of entry.content) {
        if (!['tool_use','tool_result'].includes(block?.type)) continue;
        const ref = block.type === 'tool_use' ? block.id : block.tool_use_id;
        if (typeof ref !== 'string' || !ref || ref.length > 512) return respond(res,400,'invalid_tool_reference');
        messageRefs.add(messageToolKey(ref));
        if (messageRefs.size > 128) return respond(res,400,'too_many_tool_references');
      }
    }
    function messageOwnerIssue() {
      for (const ref of messageRefs) {
        const issue = identityIssue(bindings.get('link',ref),id);
        if (issue) return issue;
      }
    }
    delete headers['x-session-affinity']; // Local routing input, not part of the upstream protocol.
    body = route.body;
    const model = route.model === auth ? null : route.model ?? null;
    const track = generate && typeof onRequest === 'function';
    const protocol = messages ? 'messages' : responses ? 'responses' : 'chat_completions';
    let task = route.session, routeReason = pooled ? null : 'fixed';
    // A recovery branch has its own task. Membership is per (session, branch),
    // not a mutable "latest branch" pointer: concurrent tabs cannot evict each other.
    const branchKey = branch => digest(scope,'chat-session-branch',route.session + ':' + branch);
    let recoveryTask;
    const pinned = Boolean(route.pinned || route.links?.toolContinuation);
    const exhausted = new Set();
    const anonymous = new Map();
    const outcomes = [];
    let waitForSlot = false, slotChecks = 0;
    function streakKey(account, owner) {
      return JSON.stringify([task, account, owner]);
    }
    function failures(account, owner) {
      return (task ? streaks : anonymous).get(streakKey(account, owner)) ?? 0;
    }
    function failed(account, owner) {
      const counts = task ? streaks : anonymous;
      const key = streakKey(account, owner);
      const count = failures(account, owner) + 1;
      counts.delete(key);
      counts.set(key, count);
      if (counts.size > 4096) counts.delete(counts.keys().next().value);
      return count;
    }
    function clearFailures(account, owner) {
      (task ? streaks : anonymous).delete(streakKey(account, owner));
    }
    let currentId, currentOwner, inspector, retried = false, emitted = false, upstreamError = null;
    let legacyInspector = false;
    function emitRequest(error) {
      if (!track || emitted) return;
      emitted = true;
      const durationMs = Math.round(performance.now() - start);
      const state = inspector?.state;
      const errorType = error ?? state?.error ?? null;
      const reportedModel = state?.model ?? model;
      const record = {
        at, platform: 'OpenAI', account: currentId ?? null, ...(currentOwner && { owner: currentOwner }), model: reportedModel === auth ? null : reportedModel, protocol,
        task: task?.slice(0,12) ?? null,
        routeReason: task && route.links && routeReason ? route.links.source + '/' + routeReason : routeReason,
        success: errorType === 'completion_unknown' ? null : errorType === null, errorType, retried,
        inputTokens: state?.usage.inputTokens ?? null, outputTokens: state?.usage.outputTokens ?? null,
        cachedTokens: state?.usage.cachedTokens ?? null, reasoningTokens: state?.usage.reasoningTokens ?? null,
        ttftMs: state?.first != null ? Math.round(state.first - start) : null,
        outputMs: !errorType && state?.first != null && state.terminal != null ? Math.round(state.terminal - state.first) : null,
        durationMs,
      };
      try { Promise.resolve(onRequest(record)).catch(reportTelemetryError); } catch { reportTelemetryError(); }
    }
    let destination, preferred, requiredOwner, trial, sharedFaults;
    function sharedLimitBlocks() {
      sharedFaults = domainFaults();
      // A shared gate runs before candidate selection, which normally schedules
      // quota refreshes. Keep the affected account's official reading current.
      for (const fault of sharedFaults ?? []) {
        if (fault.reason !== 'quota' || fault.pending) continue;
        const row = accounts().find(candidate => candidate.id === fault.id && candidate.enabled);
        if (row) quotaForecast(row);
      }
      if (sharedFaults?.length && !pendingRates.size) {
        const eligible = health.trialAccounts();
        if (eligible.size) trial = eligible;
      }
      return !trial && domainBlocked(res, sharedFaults);
    }
    function identityIssue(binding, fixedId) {
      if (!binding) return 'owner_missing';
      if (!binding.owner) return binding.task === '' && binding.account === '' ? 'owner_ambiguous' : 'owner_legacy';
      if (fixedId && binding.account !== fixedId) return 'owner_changed';
      const live = identity(binding.account);
      if (!live) return 'owner_unavailable';
      return live === binding.owner ? null : 'owner_changed';
    }
    function rejectOwner(reason) {
      routeReason = reason;
      const temporary = reason === 'owner_unavailable';
      const code = temporary ? 'identity_unavailable' : 'unknown_response_owner';
      emitRequest(code);
      respond(res,temporary ? 503 : 409,code,temporary ? '账号身份暂不可读，请稍后重试。' : '无法确认续接所属账号；请在新会话中携带完整文本，不要重发工具结果。');
      return false;
    }
    function resolveBinding(fixedId) {
      const parent = bindings.get('response',route.parent);
      const parentIssue = route.parent && identityIssue(parent,fixedId);
      if (parentIssue) return rejectOwner(parentIssue);
      if (parent?.task && route.explicit && task !== parent.task) {
        routeReason = 'conflict';
        emitRequest('task_conflict');
        respond(res,409,'task_conflict','聊天标识与上一条响应不匹配，请检查会话。');
        return false;
      }
      const history = route.links;
      const tool = history?.hasToolLinks;
      const inspectReply = history && route.singleChoice && (!task || (history.recovery && route.session &&
        identityIssue(bindings.get('task',route.session),fixedId)));
      if (tool || inspectReply) {
        const links = history.owners(bindings) ?? [];
        const known = links.filter(Boolean), first = known[0];
        // Keep existing standalone, fully closed batches usable without affinity;
        // never interpret a partly known batch or remotely stateful tools as new.
        if (tool && (first ? known.length !== links.length : !(history.recovery || history.inlineBatch)))
          return rejectOwner('owner_missing');
        if (known.some(link=>link.account !== first.account || link.task !== first.task || link.owner !== first.owner))
          return rejectOwner('owner_ambiguous');
        if (first) {
          const issue = identityIssue(first,fixedId);
          if (issue && !(issue === 'owner_changed' && history.recovery)) return rejectOwner(issue);
          if (route.explicit && first.task !== route.session) {
            const member = bindings.get('link',branchKey(first.task));
            if (member?.task !== first.task || !member.owner) return rejectOwner('owner_changed');
          }
          // The task must corroborate the link before a new branch is created;
          // a legacy, pruned or conflicting task is not proof of replacement.
          if (issue || history.toolContinuation) {
            const current = bindings.get('task',first.task);
            const currentIssue = identityIssue(current,fixedId);
            if (currentIssue !== issue) return rejectOwner(currentIssue ?? 'owner_changed');
            if (current?.account !== first.account || current.owner !== first.owner || current.task !== first.task)
              return rejectOwner('owner_changed');
          }
          if (issue) task = recoveryTask ??= randomBytes(32).toString('hex');
          else {
            task = history.resolve(bindings);
            if (!task) return rejectOwner('owner_missing');
          }
        } else if (history.recovery && route.session) {
          // Fresh credential namespaces have no inbound link. An existing session
          // with a verifiably replaced owner needs an independent task as well.
          const old = bindings.get('task',route.session);
          if (old && identityIssue(old,fixedId) === 'owner_changed') task = recoveryTask ??= randomBytes(32).toString('hex');
        }
      }
      if (parent?.task) task = parent.task;
      const current = bindings.get('task',task);
      if (!parent && (current || route.opaque)) {
        const issue = identityIssue(current,fixedId);
        if (issue) return rejectOwner(issue);
      }
      preferred = parent?.account ?? current?.account;
      requiredOwner = parent?.owner ?? current?.owner;
      return true;
    }
    function quotaStorageError() {
      routeReason = 'storage';
      emitRequest('quota_state_unavailable');
      return respond(res, 503, 'quota_state_unavailable', '无法读取本机额度状态，请稍后重试。');
    }
    function selectDestination() {
      // Recheck after consuming the body so revocation applies to pending uploads too.
      if (pooled) {
        if (poolAuthorize(auth) !== true) return respond(res, 401, 'invalid_key');
        if (generate && sharedLimitBlocks()) return;
        if (!resolveBinding()) return;
        if (trial && preferred && !trial.has(preferred)) { domainBlocked(res, sharedFaults); return; }
        const previousRow = preferred && accounts().find(row => row.id === preferred);
        const usable = previousRow?.enabled && poolAvailable(previousRow) && !quotaHold(previousRow, requiredOwner);
        const canMove = generate && preferred && !pinned && !trial;
        const previouslyFailed = canMove && failures(preferred, requiredOwner) >= failureLimit;
        if (previouslyFailed) exhausted.add(preferred);
        const delay = generate && usable && !exhausted.has(preferred) && waiting(preferred, model);
        if (delay) {
          res.setHeader('retry-after', String(delay));
          emitRequest('pool_unavailable');
          return respond(res,503,'pool_unavailable','原账号暂时繁忙，请在等待期结束后重试。');
        }
        if (generate && usable && !exhausted.has(preferred) && full(preferred)) {
          if (canMove && allowFailover(503, 'busy') && ++slotChecks <= failureLimit) {
            if (failed(preferred, requiredOwner) < failureLimit) {
              waitForSlot = true;
              return false;
            }
            exhausted.add(preferred);
          } else {
            routeReason = 'busy';
            res.setHeader('retry-after','1');
            emitRequest('task_busy');
            return respond(res,503,'task_busy','原账号并发已满，请稍后重试。');
          }
        }
        destination = nextPoolAccount(exhausted, preferred, model, generate, pinned || Boolean(trial), Boolean(task), trial);
        // A previous call may have run out of alternatives. Allow a recovered
        // primary on a later call if it is now the only eligible account.
        if (!destination && previouslyFailed && usable && !full(preferred)) {
          destination = nextPoolAccount(undefined, preferred, model, generate, true);
          if (destination) exhausted.delete(preferred);
        }
        if (!destination) {
          if (trial) { domainBlocked(res, sharedFaults); return; }
          if (preferred && route.pinned) routeReason = 'pinned';
          const candidates = accounts().filter(row => row.enabled && validId(row.id) && validPort(row.port) &&
            !exhausted.has(row.id) && policy.permits(row.id, 'pool') && poolAvailable(row) && (!pinned || !preferred || row.id === preferred));
          const rules = tags.snapshot();
          const eligible = candidates.filter(row => rules.allows(row.id));
          if (candidates.length && !eligible.length) {
            emitRequest('tag_unavailable');
            return respond(res, 503, 'tag_unavailable', '候选账号均受标签限制。请检查暂停设置、每日上限或小量测试时段。');
          }
          const lookup = generate && eligible.length ? availability?.snapshot({ details: true }) : undefined;
          const holds = generate ? eligible.map(row => quotaHold(row, identity(row.id), lookup)) : [];
          if (holds.length && holds.every(Boolean)) {
            routeReason = 'empty';
            emitRequest('quota_exhausted');
            return respondQuota(res, holds, '候选账号额度已耗尽，等待官方刷新确认恢复。');
          }
          const detail = health.unavailable(eligible.map(row => row.id), model);
          if (detail.wait !== null) res.setHeader('retry-after', detail.wait);
          emitRequest('pool_unavailable');
          return respond(res, 503, 'pool_unavailable', detail.message);
        }

      } else {
        if (authorizeKey && authorizeKey(auth, path) !== id) return respond(res, 401, 'invalid_key');
        const row = accounts().find(member => member.id === id);
        if (!row || !row.enabled) return respond(res, 401, 'invalid_key_or_disabled_account');
        if (!validPort(row.port)) return respond(res, 503, 'account_configuration_invalid');
        let key;
        try { key = backendKey(id, row.port); } catch { return respond(res, 503, 'account_not_ready'); }
        if (!authorizeKey && !timingSafeEqual(Buffer.from(auth), Buffer.from(clientKey(id, key)))) {
          return respond(res, 401, 'invalid_key');
        }
        if (scope !== clientKey(id, key)) return respond(res,503,'account_not_ready');
        if (!policy.permits(id, 'fixed')) return respond(res, 403, 'account_not_admitted', '该账号未获本地流量准入。');
        if (generate && sharedLimitBlocks()) return;
        const messageIssue = messageOwnerIssue();
        if (messageIssue) return rejectOwner(messageIssue);
        if (!resolveBinding(id)) return;
        if (trial && (!trial.has(id) || !poolAvailable(row))) { domainBlocked(res, sharedFaults); return; }
        const owner = identity(id);
        const hold = generate && quotaHold(row, owner);
        if (hold) {
          if (row.enabled) quotaForecast(row);
          return respondQuota(res, [hold], '账号额度不可用，等待官方刷新确认恢复。');
        }
        const delay = generate && waiting(id, model);
        if (delay) {
          res.setHeader('retry-after', String(delay));
          return respond(res,503,'account_unavailable','原账号暂时繁忙，请在等待期结束后重试。');
        }
        const settle = reserve(id, model, generate, trial);
        if (!settle) {
          if (trial) { domainBlocked(res, sharedFaults); return; }
          currentId = id;
          if (generate && full(id)) {
            emitRequest('account_concurrency_limit');
            return respond(res, 429, 'account_concurrency_limit', '该账号并发已满，请稍后重试。');
          }
          const detail = health.unavailable([id], model);
          if (detail.wait !== null) res.setHeader('retry-after', detail.wait);
          emitRequest('account_unavailable');
          return respond(res, 503, 'account_unavailable', detail.message);
        }
        destination = { row, key, settle, owner };
      }
      if ((generate && !destination.owner) || (requiredOwner && preferred === destination.row.id && requiredOwner !== destination.owner)) {
        destination.settle(null,false);
        return rejectOwner(destination.owner ? 'owner_changed' : 'owner_unavailable');
      }
      destination.outboundBody = bodyFor(destination);
      const denied = policy.spend({ id: destination.row.id, path, body: destination.outboundBody });
      if (denied) {
        destination.settle(null, false);
        currentId = destination.row.id;
        if (denied.retryAfter) res.setHeader('retry-after', denied.retryAfter);
        emitRequest(denied.code);
        return respond(res, denied.status, denied.code, denied.message);
      }
      if (pooled) {
        if (generate && !chargeTag(destination)) {
          destination.settle(null, false);
          emitRequest('tag_unavailable');
          return respond(res, 503, 'tag_unavailable', '标签已暂停、达到上限或计数暂不可用。');
        }
        routeReason = route.parent ? 'parent' : destination.reason;
        if (generate && !route.parent && !preferred) activeAccount = destination.row.id;
      }
      if (generate && !route.links?.toolContinuation && (!route.parent || !bindings.get('task',task))) {
        destination.bindTask = Boolean(task);
        destination.previousBinding = bindings.get('task',task);
      }
      return true;
    }
    try {
      for (;;) {
        waitForSlot = false;
        const selected = (task || route.parent || route.links)
          ? bindings.atomic(selectDestination) : selectDestination();
        if (selected) break;
        if (!waitForSlot) return;
        // Release the binding transaction while waiting. Recheck permissions,
        // ownership and capacity because another request may have finished.
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (res.destroyed) return;
        task = route.session;
        preferred = requiredOwner = trial = undefined;
      }
    } catch (error) {
      destination?.settle?.(null,false);
      if (error.code === 'quota_state_unavailable') return quotaStorageError();
      if (res.headersSent) return;
      routeReason = 'storage';
      emitRequest('binding_unavailable');
      return respond(res,503,'binding_unavailable','无法完成账号选择或保存绑定，请稍后重试。');
    }

    function bodyFor({ row, owner }) {
      return !messages && generate && root && !auth.startsWith('quality.') ? teamFastBody(root, row.id, owner, body) : body;
    }

    function chargeTag(target) {
      try { return tags.snapshot().charge(target.row.id); }
      catch { return false; }
    }
    let active, retryAfter, upstreamStatus, settle, failure;
    let counted = false, deferCooldown = false;
    let published, healthAttempt, refineLimit;
    function publishLimit(signal) {
      if (!['rate', 'quota'].includes(signal?.reason)) return;
      pendingRates.add(res);
      if (published?.reason === signal.reason && published.until === signal.until) return;
      if (health.recordFailure(currentId, model, signal, healthAttempt)) published = signal;
    }
    function result(status, fields = {}) {
      if (observeUsage) onResult({ id: currentId, status, path, ...(status === 429 && retryAfter !== undefined && { retryAfter }), ...fields });
      else if (!fields.interrupted) onResult({ id: currentId, status });
    }
    let pendingMove, limitRetryTimer;
    const attempts = new Map();
    // Without an upstream hint the health store applies its own doubled pause,
    // so read the authoritative window back instead of inventing one here.
    function limitDeadline() {
      if (failure.until > now()) return failure.until;
      const fault = health.snapshot().find(candidate => candidate.id === currentId &&
        (candidate.model === null || candidate.model === model) &&
        (candidate.reason === 'rate' || candidate.reason === 'quota'));
      return fault?.until && fault.until > now() ? fault.until : null;
    }
    function retryAgain(deadline) {
      const wait = deadline - now() + rateRetryMarginMs;
      const row = accounts().find(candidate => candidate.id === currentId);
      return wait >= 0 && wait <= rateRetryMaxWaitMs && (attempts.get(currentId) ?? 0) < 2 &&
        Boolean(row) && poolAvailable(row) && identity(row.id) === currentOwner;
    }
    // A rate limit rejects the request before any generation work starts, so the
    // same account can be tried once more after the stated window without
    // duplicating output. Longer windows are handed back with Retry-After and
    // the next real request performs the single trial instead.
    function retryLimited(status) {
      counted = true;
      const deadline = limitDeadline();
      if (!deadline) return false;
      const key = JSON.stringify([currentId, model]);
      retryWindows.set(key, Math.max(deadline, retryWindows.get(key) ?? 0));
      if (!retryAgain(deadline)) {
        res.setHeader('retry-after', String(Math.max(1, Math.ceil((deadline - now()) / 1000))));
        return false;
      }
      // Release our own slot now; the retry re-runs the normal dispatch so it
      // reserves the same account through the existing single-trial path.
      settle(null, false);
      retried = true;
      result(status, { retried: true });
      pendingRates.delete(res);
      limitRetryTimer = setTimeout(() => {
        limitRetryTimer = undefined;
        if (res.destroyed || res.headersSent) return;
        upstreamStatus = retryAfter = failure = undefined;
        counted = deferCooldown = false;
        let selected;
        try {
          // The pause is due now, so this re-dispatch is the documented single trial.
          trial = health.trialAccounts();
          selected = (task || route.parent || route.links)
            ? bindings.atomic(selectDestination) : selectDestination();
        } catch (error) {
          if (error.code === 'quota_state_unavailable') return quotaStorageError();
          if (!res.headersSent && !res.destroyed) respond(res, 503, 'binding_unavailable');
          return;
        }
        if (selected) return forward(destination);
        if (res.headersSent || res.destroyed) return;
        res.setHeader('retry-after', String(Math.max(1, Math.ceil((deadline - now()) / 1000))));
        respond(res, 429, 'rate_limited');
      }, deadline - now() + rateRetryMarginMs);
      limitRetryTimer.unref?.();
      return true;
    }
    function retryRejected(status, expired = false) {
      if (!generate || trial || !pooled || res.destroyed || res.headersSent || !failure) return false;
      const authRejected = failure.reason === 'auth' && status === 401 && expired;
      // A rate limit stops the request before the upstream starts generating, so
      // waiting for the stated window and trying the same account once cannot
      // duplicate output. It is not failover: the account never changes, because
      // switching accounts would sidestep the limit instead of honoring it.
      const limited = failure.reason === 'rate';
      if (!authRejected && !limited && !failure.replay) return false;
      if (route.hostedTools && status >= 500 && failure.reason !== 'connection') return false;
      if (limited) return retryLimited(status);
      if (!allowFailover(status, failure.reason)) return false;

      const row = accounts().find(candidate => candidate.id === currentId);
      let unavailable;
      try {
        unavailable = !row?.enabled || !poolAvailable(row) || quotaHold(row, currentOwner);
      } catch {
        quotaStorageError();
        return true;
      }
      counted = true;
      const count = failed(currentId, currentOwner);
      const deadline = failure.until > now() ? failure.until : null;
      // A request without a task cannot resume its streak after an explicit
      // server cooldown. The account is unavailable for this dispatch.
      const move = unavailable || authRejected || count >= failureLimit || (!task && deadline !== null);
      deferCooldown = !move || (unavailable && !authRejected && count < failureLimit);
      if (deadline && !move) {
        const key = JSON.stringify([currentId, model]);
        retryWindows.set(key, Math.max(deadline, retryWindows.get(key) ?? 0));
        res.setHeader('retry-after', String(waiting(currentId, model)));
        return false;
      }
      if (move && pinned) return false;
      if (!move && attempts.get(currentId) >= failureLimit) return false;
      if (move) exhausted.add(currentId);

      let next, issue;
      function selectRetry() {
        if (poolAuthorize(auth) !== true || pendingRates.size || domainFaults()?.length !== 0) return false;
        const linked = bindings.get('task', task);
        issue = task && identityIssue(linked);
        if (issue) return false;
        const expected = pendingMove ?? { account: currentId, owner: currentOwner };
        const concurrentMove = linked && (linked.account !== expected.account || linked.owner !== expected.owner);
        if (concurrentMove && (pinned || linked.account === expected.account)) return false;
        let target = move ? undefined : currentId;
        if (concurrentMove) target = linked.account;
        // Release our own slot before reserving the same account again.
        if (!move) settle(null, false);
        next = nextPoolAccount(exhausted, target, model, true, Boolean(target));
        if (!next) return false;
        if (!next.owner || (target && next.owner !== (concurrentMove ? linked.owner : currentOwner))) {
          issue = next.owner ? 'owner_changed' : 'owner_unavailable';
          next.settle(null, false);
          return false;
        }
        next.outboundBody = bodyFor(next);
        if (policy.spend({ id: next.row.id, path, body: next.outboundBody }) || !chargeTag(next)) {
          next.settle(null, false);
          return false;
        }
        next.bindTask = Boolean(task && !pinned);
        next.previousBinding = linked;
        return true;
      }
      try {
        if (!(task ? bindings.atomic(selectRetry) : selectRetry())) {
          if (!issue) return false;
          rejectOwner(issue);
          return true;
        }
      } catch (error) {
        next?.settle(null, false);
        if (error.code === 'quota_state_unavailable') { quotaStorageError(); return true; }
        routeReason = 'storage';
        return false;
      }
      const changed = currentId !== next.row.id;
      if (move) {
        const outcome = settle(deferCooldown ? null : failure, false, next.row.id);
        if (outcome) outcomes.push(outcome);
      }
      if (!health.storageOK()) {
        next.settle(null, false);
        return false;
      }
      retried = true;
      result(status, { retried: true });
      if (changed) {
        routeReason = 'retry';
        onFailover({ from: currentId, to: next.row.id, status });
      }
      upstreamStatus = retryAfter = failure = undefined;
      counted = deferCooldown = false;
      active.destroy();
      forward(next);
      return true;
    }

    function saveSuccessfulMove() {
      if (!pendingMove) return;
      try {
        bindings.atomic(() => {
          const actual = bindings.get('task', task);
          if (actual?.account !== pendingMove.account || actual.owner !== pendingMove.owner ||
              identity(currentId) !== currentOwner) return;
          bindings.put('task', task, task, currentId, currentOwner);
          clearFailures(actual.account, actual.owner);
        });
      } catch {
        console.warn('请求已完成，但未能保存新账号绑定。');
      }
    }

    function forward({ row, key, owner, settle: finishAttempt, bindTask, previousBinding, outboundBody }) {
      settle = finishAttempt;
      currentId = row.id;
      currentOwner = owner;
      pendingMove = undefined;
      function commitDispatch() {
        const live = identity(row.id);
        if ((generate && !live) || owner !== live) return live ? 'owner_changed' : 'owner_unavailable';
        if (bindTask) {
          const actual = bindings.get('task',task);
          if ((actual?.owner !== previousBinding?.owner || actual?.account !== previousBinding?.account) &&
              !(actual?.owner === owner && actual?.account === row.id)) return 'owner_changed';
          // Establish a new task before dispatch, but retain a known owner until
          // the replacement has actually completed the request.
          if (actual && actual.account !== row.id) pendingMove = actual;
          else bindings.put('task',task,task,row.id,owner);
          if (!actual && route.explicit && task === recoveryTask)
            bindings.put('link',branchKey(task),task,row.id,owner);
        }
      }
      try {
        const hold = generate && quotaHold(row, owner);
        if (hold) {
          settle(null, false);
          const issue = identityIssue({ account: row.id, owner });
          if (issue) return rejectOwner(issue);
          emitRequest('quota_exhausted');
          return respondQuota(res, [hold], '账号额度已耗尽，等待官方刷新确认恢复。');
        }
        const issue = bindTask ? bindings.atomic(commitDispatch) : commitDispatch();
        if (issue) { settle(null,false); return rejectOwner(issue); }
      } catch (error) {
        settle(null,false);
        if (error.code === 'quota_state_unavailable') return quotaStorageError();
        routeReason = 'storage';
        emitRequest('binding_unavailable');
        return respond(res,503,'binding_unavailable','无法保存任务绑定；请求没有转发。');
      }
      attempts.set(row.id, (attempts.get(row.id) ?? 0) + 1);
      healthAttempt = health.capture?.(row.id);
      const bodyHeaders = outboundBody ? { 'content-type': 'application/json', 'content-length': outboundBody.length } : {};
      const upstream = request({
        hostname: '127.0.0.1', port: row.port, path: upstreamPath, method: req.method,
        ...(messages && { createConnection: (_options, callback) => {
          connectExecutor(row, (err, socket) => {
            try {
              if (!err && !res.destroyed && !res.headersSent && authorizeKey(auth, path) === id &&
                  identity(id) === owner && !messageOwnerIssue() && backendKey(id,row.port) === key && accounts().some(r => r.id === id && r.port === row.port && r.enabled)) {
                return callback(null, socket);
              }
            } catch { /* Fail closed after async peer verification. */ }
            socket?.destroy();
            callback(new Error('固定执行器不可用'));
          });
        }}),
        headers: { ...headers, ...bodyHeaders, authorization: `Bearer ${key}` },
      }, async incoming => {
        clearTimeout(headerTimer);
        if (res.destroyed || res.headersSent) return incoming.destroy();
        const safe = endToEndHeaders(incoming.headers, responses ? codexResponseHeaders : responseHeaders);
        retryAfter = safe['retry-after'];
        upstreamStatus = incoming.statusCode;
        const receivedAt = now();
        let errorBody;
        if ([400, 401, 403, 404, 429, 500, 502, 503].includes(upstreamStatus)) {
          const limitHeaders = { ...endToEndHeaders(incoming.headers, ['retry-after', 'retry-after-ms']),
            'x-ratelimit-scope': incoming.headers['x-ratelimit-scope'] };
          failure = failureOf(upstreamStatus, null, limitHeaders, receivedAt);
          if (failure?.reason === 'rate') {
            pendingRates.add(res);
            refineLimit = health.beginLimit(currentId, model, failure, healthAttempt, receivedAt);
            if (refineLimit) published = failure;
          }
          const plain = !incoming.headers['content-encoding'] || incoming.headers['content-encoding'] === 'identity';
          if (plain && !(Number(incoming.headers['content-length']) > errorBodyLimit)) {
            incoming.setTimeout(responseHeaderTimeoutMs, () => incoming.destroy(new Error('Incomplete upstream error')));
            try {
              errorBody = await readErrorBody(incoming);
            } catch {
              if (!res.destroyed && !res.headersSent) {
                upstreamError = 'upstream_error';
                if (retryAfter !== undefined) res.setHeader('retry-after', retryAfter);
                respond(res, upstreamStatus, upstreamError);
              }
              return;
            }
            if (active !== upstream || res.destroyed || res.headersSent) return incoming.destroy();
            if (!incoming.readableEnded) incoming.setTimeout(0);
            if (incoming.readableEnded && errorBody.length <= errorBodyLimit) {
              let payload;
              try { payload = JSON.parse(errorBody); } catch { /* A plain 429 still signals rejection. */ }
              failure = failureOf(upstreamStatus, payload, limitHeaders, receivedAt);
              if (refineLimit) {
                refineLimit(failure);
                refineLimit = null;
              } else publishLimit(failure);
              const code = payload?.error?.code ?? payload?.error?.type;
              const expired = ['token_expired', 'invalid_token', 'token_revoked', 'invalid_grant', 'refresh_token_reused'].includes(code);
              if (retryRejected(upstreamStatus, expired)) return;
            }
          }
          // Compressed or oversized bodies pass through without further parsing.
          // Finalize the header limit now so a slow downstream cannot retain a pending writer.
          if (refineLimit) {
            refineLimit();
            refineLimit = null;
          }
          // writeHead takes precedence over setHeader; publish the resolved hint
          // in the forwarded headers, not just on the local response object.
          const seconds = Math.ceil((failure?.until - now()) / 1000);
          if (upstreamStatus === 429 && seconds > 0) safe['retry-after'] = retryAfter = String(seconds);
        }
        res.writeHead(incoming.statusCode, safe);
        res.flushHeaders();
        incoming.on('error', () => { upstreamError = 'upstream_error'; res.destroy(); });
        legacyInspector = observeUsage && path === '/v1/responses' && isResponsesSse(safe['content-type'], safe['content-encoding']);
        if (generate || legacyInspector) {
          inspector = observeBody(protocol, safe['content-type'], safe['content-encoding'], undefined, payload => {
            if (upstreamStatus >= 300) return;
            const signal = failureOf(upstreamStatus, payload, incoming.headers, now());
            if (['rate', 'quota'].includes(signal?.reason)) { failure = signal; publishLimit(signal); }
            else failure ??= signal;
          }, id => {
            if (!owner || owner !== identity(row.id) || upstreamStatus >= 300) return;
            const key = digest(scope,'response',id);
            try { bindings.put('response',key,task ?? '',row.id,owner); }
            catch { console.warn('无法保存响应归属，依赖此响应的后续请求可能无法继续。'); }
          }, upstreamStatus < 300 && owner && route.singleChoice && route.links ? (() => {
            const observeLink = route.links.observe(bindings,task,row.id,id=>{task=id;},owner);
            return (...args) => { if (owner === identity(row.id)) observeLink(...args); };
          })() : undefined, trial ? { choices: route.choices } : undefined, messages && upstreamStatus < 300 ? refs => {
            if (!owner || identity(row.id) !== owner) return;
            try { bindings.atomic(() => {
              for (const ref of refs) {
                const k = messageToolKey(ref), old = bindings.get('link',k);
                if (!old) bindings.put('link',k,'',row.id,owner);
                else if (old.owner && (old.owner !== owner || old.account !== row.id)) bindings.markAmbiguousLink(k);
              }
            }); } catch { console.warn('无法保存 Messages 工具归属；后续未知引用将被拒绝。'); }
          } : undefined);
          if (errorBody) inspector.push(errorBody);
          if (incoming.readableEnded) inspector.end();
          else incoming.once('end', () => inspector.end());
          incoming.on('data', chunk => inspector.push(chunk));
        }
        if (incoming.readableEnded) res.end(errorBody);
        else {
          if (errorBody) res.write(errorBody);
          incoming.pipe(res);
        }
      });
      active = upstream;
      // A slow stream is valid after headers. Only bound the wait for a final status.
      const headerTimer = setTimeout(() => {
        if (active !== upstream || res.destroyed || res.headersSent) return;
        upstreamError = 'upstream_header_timeout';
        active = undefined;
        upstream.destroy();
        respond(res, 504, upstreamError);
      }, responseHeaderTimeoutMs);
      upstream.once('close', () => clearTimeout(headerTimer));
      upstream.on('error', error => {
        clearTimeout(headerTimer);
        if (active !== upstream || res.destroyed) return;
        if (!res.headersSent && !upstreamStatus && error.code === 'ECONNREFUSED') {
          failure = { reason: 'connection', replay: true };
          if (retryRejected(502)) return;
        }
        upstreamError = 'upstream_error';
        if (!res.headersSent) respond(res, 502, 'bound_account_unavailable');
        else res.destroy();
      });
      upstream.end(outboundBody);
    }
    // A lost connection or a failed stream may already have produced work.
    // Count a confirmed upstream failure once, without replaying this request.
    function countUnreplayedFailure() {
      if (counted || !pooled || !generate || trial || !task) return;
      if (['rate', 'quota', 'model', 'auth'].includes(failure?.reason)) return;
      if (!upstreamStatus && !upstreamError) return;
      const status = upstreamStatus ?? 502;
      const temporary = ['overload', 'temporary', 'connection'].includes(failure?.reason);
      if (!upstreamError && status < 500 && !temporary) return;
      if (!allowFailover(status, failure?.reason ?? 'connection')) return;
      counted = true;
      const count = failed(currentId, currentOwner);
      deferCooldown = count < failureLimit && !(failure?.until > now());
    }
    function finish(normalChatEnd = false) {
      pendingRates.delete(res);
      let error = upstreamError;
      if (!error && (res.statusCode < 200 || res.statusCode >= 300)) {
        error = `http_${res.statusCode}`;
        const reason = inspector?.state.error;
        if ([400, 404].includes(res.statusCode) && reason === 'model_not_found') error = reason;
        if (res.statusCode === 401 && reason === 'instance_key_rejected') error = reason;
      }
      const complete = trial ? inspector?.state.trialCompleted
        : (normalChatEnd || inspector?.state.completed === true) && !inspector?.state.unconfirmed;
      const success = !error && !failure && complete && !inspector.state.error;
      if (success && pooled && generate) {
        clearFailures(currentId, currentOwner);
        saveSuccessfulMove();
        if (!pinned && (!activeAccount || activeAccount === (preferred ?? destination.row.id))) activeAccount = currentId;
      } else countUnreplayedFailure();
      settle(published || deferCooldown ? null : failure, success);
      outcomes.forEach((outcome, index) => outcome(success && index === outcomes.length - 1));
      const outcomeError = error ?? inspector?.state.error ?? (failure ? 'upstream_error' : null);
      const unknown = generate && !outcomeError && !complete;
      emitRequest(unknown ? 'completion_unknown' : outcomeError);
      const details = legacyInspector || (observeUsage && messages && inspector) ? inspector.result() : {};
      if (unknown) details.completed = null;
      else if (failure || inspector?.state.error) details.completed = false;
      result(res.statusCode, details);
    }
    res.once('finish', () => {
      refineLimit?.();
      finish();
    });
    res.once('close', () => {
      if (limitRetryTimer) { clearTimeout(limitRetryTimer); limitRetryTimer = undefined; }
      refineLimit?.();
      pendingRates.delete(res);
      if (trial) active?.destroy();
      if (!res.writableFinished) {
        const state = inspector?.state;
        // A consumer can close after the final model event, before HTTP finishes.
        const ended = messages ? state?.completed && !state.unconfirmed : responses ? state?.completed : route.singleChoice && state?.chatFinished;
        if (!trial && ended && res.headersSent && res.statusCode >= 200 && res.statusCode < 300 &&
            !upstreamError && !failure && !state.error) {
          finish(true);
        } else {
          if (upstreamError || state?.error) countUnreplayedFailure();
          settle(published || deferCooldown ? null : failure, false);
          for (const outcome of outcomes) outcome(false);
          emitRequest(upstreamError ?? state?.error ?? 'client_aborted');
          result(res.headersSent ? res.statusCode : upstreamStatus ?? 499, { interrupted: true });
        }
      }
      active?.destroy();
    });
    forward(destination);
  });
  server.reserveProbe = reserveProbe;
  const probe = createQualityProbe({ accounts, backendKey, reserveProbe, now,
    capture: health.capture, beginLimit: health.beginLimit, onLimit: health.recordFailure });
  const monitor = createQualityMonitor({ config: qualityConfig, probe: async args => {
    if (pendingRates.size || domainFaults()?.length !== 0 || !health.allowed(args.id,args.model)) return {success:false};
    const settle = health.acquire(args.id, args.model, true, true);
    if (!settle) return {success:false};
    let result;
    try { result = await probe(args); return result; }
    finally { settle(result?.recordedFailure ? null : result?.failure ?? null, false); }
  },
    eligible: (id, model) => probeEligible(id, model) && health.allowed(id, model),
    capture: health.capture, quarantine: (id, model, attempt) => health.quarantine(id, model, attempt), now });
  // A single administrator request needs no scheduled probe budget. All configured
  // account, rate, token, tag and concurrency limits still apply at dispatch.
  const manualProbe = createQualityProbe({ accounts, backendKey, now,
    reserveProbe: args => reserveProbe(args, true),
    capture: health.capture, beginLimit: health.beginLimit, onLimit: health.recordFailure });
  let recovery;
  server.recoverModel = (id, model) => recovery.manual(id, model, manualProbe);
  server.on('listening', () => {
    recovery = startRecovery({ health, accounts, available: poolAvailable, probe,
      revision: () => catalogRevision(root), config: recoveryConfig, now });
    monitor.start();
  });
  server.on('close', () => { recovery?.stop(); monitor.stop(); bindings.close(); });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [op, id, extra] = process.argv.slice(2);
  try {
    if (op === 'key' && id && !extra) {
      if (!readAccounts(rootDir).some(row => row.id === id && row.enabled)) throw new Error('账号未启用');
      console.log(clientKey(id, readBackendKey(rootDir, id)));
    } else if (op === 'serve' && !id) {
      const server = gateway({ persistBindings: true, onResult: ({ id, status }) => console.log(`${id} ${status}`) });
      server.on('error', e => { console.error(`网关无法启动：${e.code ?? '未知错误'}`); process.exitCode = 1; });
      server.listen(18316, '127.0.0.1', () => console.log('Codex 多账号网关： http://127.0.0.1:18316/v1'));
    } else throw new Error('用法：node pool/gateway.mjs serve | key ID');
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
