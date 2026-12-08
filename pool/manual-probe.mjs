import { request } from 'node:http';
import { validId } from './accounts.mjs';
import { modelId } from './observe.mjs';
import { failureOf } from './health.mjs';

const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const unavailable = (status = null, failure = null) => ({ success: false, status, failure });

async function readJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    if ((size += chunk.byteLength) > 64 * 1024) throw new Error('探测响应过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

// Explicit direct transport: do not inherit a global fetch dispatcher or HTTP proxy.
function postLocal(url, { headers, signal, body }) {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method: 'POST', agent: false, headers, signal }, incoming => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === 'string') headers.set(name, value);
      resolve({ status: incoming.statusCode, headers, body: incoming });
    });
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

// Only the named local instance is contacted;
// no redirect, fallback, retry, session state or gateway key is used here.
export function createManualProbe({ accounts, backendKey, charge, now = Date.now }) {
  return async ({ id, model, input }) => {
    let deadline;
    try {
      if (!validId(id) || !modelId(model) || typeof input !== 'string' || !input || input.length > 512) return unavailable();
      const row = accounts().find(row => row.id === id && row.enabled === true);
      if (!row || !bounded(row.port, 18400, 19499)) return unavailable();
      const key = backendKey(id, row.port);
      if (!key || typeof key !== 'string') return unavailable();
      const path = '/v1/responses';
      const body = Buffer.from(JSON.stringify({ model, input, stream: false, store: false, max_output_tokens: 64 }));
      if (!charge(id)) return { ...unavailable(), issue: '当前账号、并发或请求预算限制了测试，请稍后重试。' };
      deadline = AbortSignal.timeout(12_000);
      const response = await postLocal(`http://127.0.0.1:${row.port}${path}`, {
        body, signal: deadline,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
      });
      const headers = Object.fromEntries(response.headers), receivedAt = now();
      let payload;
      try { payload = await readJson(response); } catch { /* HTTP status/Retry-After remain authoritative. */ }
      const failure = failureOf(response.status, payload, headers, receivedAt)
        ?? (response.status === 401 ? { reason: 'auth' } : null);
      if (response.status !== 200 || failure || payload?.error || payload?.status !== 'completed' || payload.model !== model) {
        const issue = deadline.aborted ? '读取响应超时。' : response.status !== 200 ? '请求失败（HTTP ' + response.status + '）。'
          : payload?.model && payload.model !== model ? '返回模型与指定模型不一致。' : '未收到完整有效的模型响应。';
        return { ...unavailable(response.status, failure), issue };
      }
      const messages = Array.isArray(payload.output) && payload.output.filter(item => item?.type !== 'reasoning');
      const msg = messages?.[0];
      if (messages.length !== 1 || msg?.type !== 'message' || msg.role !== 'assistant' || msg.status && msg.status !== 'completed' ||
          msg.content?.length !== 1 || msg.content[0]?.type !== 'output_text') return unavailable(response.status);
      const answer = msg.content[0].text;
      if (typeof answer !== 'string' || !answer.trim() || answer.length > 1024) return unavailable(response.status);
      return { success: true, status: 200, model, answer: answer.trim() };
    } catch {
      return { ...unavailable(), issue: deadline?.aborted ? '请求超时。' : '无法连接账号实例或读取响应。' };
    }
  };
}

