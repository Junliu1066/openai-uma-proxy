import { request } from 'node:http';
import { validId } from './account-catalog.mjs';
import { modelId } from './observe.mjs';
import { failureOf } from './health.mjs';
import { parseEvidence } from './response-metadata.mjs';
import { recoveryLimits } from './recovery-budget.mjs';

const questions = [
  ['What is 17 plus 26?', '43'],
  ['What is the smallest of 14, 29 and 8?', '8'],
  ['How many letters are in the word planet?', '6'],
  ['What is 7 multiplied by 9?', '63'],
];
const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const unavailable = (status = null, failure = null) => ({ success: false, status, failure });

async function readJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    if ((size += chunk.byteLength) > 64 * 1024) throw new Error('探测响应过大');
    chunks.push(chunk);
  }
  return parseEvidence(Buffer.concat(chunks, size));
}

// Explicit direct transport: do not inherit a global fetch dispatcher or HTTP proxy.
function postLocal(url, { headers, signal, body, createConnection }) {
  return new Promise((resolve, reject) => {
    const transport = createConnection ? { createConnection } : { agent: false };
    const outgoing = request(url, { method: 'POST', ...transport, headers, signal }, incoming => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === 'string') headers.set(name, value);
      resolve({ status: incoming.statusCode, headers, body: incoming });
    });
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

// Shared by recovery and quality. Only the named local instance is contacted;
// no redirect, fallback, retry, session state or gateway key is used here.
export function createQualityProbe({ accounts, backendKey, connectExecutor, recoveryBody, reserveProbe, beginLimit, onLimit, capture = () => null, now = Date.now, fetchImpl = postLocal }) {
  return async ({ id, model, input, signal, beforeSend, leaseCurrent }) => {
    let release, deadline;
    try {
      if (signal?.aborted || !validId(id) || !modelId(model) || typeof input !== 'string' || !input || input.length > 512) return unavailable();
      const row = accounts().find(row => row.id === id && row.enabled === true);
      if (!row || !bounded(row.port, 18400, 19499)) return unavailable();
      const stamp = capture(id);
      const key = backendKey(id, row.port);
      if (!key || typeof key !== 'string') return unavailable();
      const path = '/v1/responses';
      const base = Buffer.from(JSON.stringify({
        model, input, stream: false, store: false, max_output_tokens: recoveryLimits.outputTokens,
      }));
      const body = recoveryBody ? recoveryBody(id, stamp?.owner, base) : base;
      let reason = '未能取得复测许可', wait = 0;
      release = reserveProbe({ id, model, path, body, leaseCurrent, onDenied: (message, seconds) => { reason = message; wait = seconds; } });
      if (typeof release !== 'function') return { ...unavailable(), issue: `测试未发出：${reason}。${wait > 0 ? `${wait} 秒后可再试。` : ''}` };
      if (signal?.aborted || stamp?.owner !== capture(id)?.owner || (beforeSend && !beforeSend(row))) return unavailable();
      deadline = AbortSignal.timeout(12_000);
      const response = await fetchImpl(`http://127.0.0.1:${row.port}${path}`, {
        ...(connectExecutor && { createConnection: (_,callback) => { connectExecutor(row,callback); } }),
        method: 'POST', redirect: 'error', body, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
      });
      const headers = Object.fromEntries(response.headers), receivedAt = now();
      const fromHeaders = failureOf(response.status, null, headers, receivedAt);
      const publish = failure => {
        try { return onLimit?.(id, model, failure, stamp ?? undefined) === true; } catch { return false; }
      };
      // A stalled body cannot defer a known service restriction. Use the same
      // reference time for relative hints; reading slowly must not extend them.
      const refine = fromHeaders?.reason === 'rate'
        ? beginLimit?.(id, model, fromHeaders, stamp ?? undefined, receivedAt) : null;
      let recordedFailure = Boolean(refine) || fromHeaders !== null && publish(fromHeaders);
      let payload;
      try { payload = await readJson(response); } catch { /* HTTP status/Retry-After remain authoritative. */ }
      const failure = failureOf(response.status, payload, headers, receivedAt);
      if (refine) refine(failure);
      else if (failure && (!recordedFailure || failure.reason !== fromHeaders?.reason || failure.until !== fromHeaders?.until)) {
        recordedFailure = publish(failure);
      }
      if (response.status !== 200 || failure || payload?.error != null || payload?.response != null ||
          payload?.incomplete_details != null || payload?.status !== 'completed' || payload.model !== model) {
        const issue = deadline.aborted ? '读取响应超时。' : response.status !== 200 ? '请求失败（HTTP ' + response.status + '）。'
          : payload?.model && payload.model !== model ? '返回模型与指定模型不一致。' : '未收到完整有效的模型响应。';
        return { ...unavailable(response.status, failure), recordedFailure, issue };
      }
      if (payload.id !== undefined && (typeof payload.id !== 'string' || !payload.id.trim() || payload.id.length > 512)) return unavailable(response.status);
      if (!Array.isArray(payload.output) || payload.output.some(item => !item || item.error != null ||
          (item.status !== undefined && item.status !== 'completed'))) return unavailable(response.status);
      const messages = payload.output.filter(item => item.type !== 'reasoning');
      const [msg] = messages;
      if (messages.length !== 1 || msg.type !== 'message' || msg.role !== 'assistant' || !Array.isArray(msg.content) ||
          msg.content.length !== 1 || msg.content[0]?.type !== 'output_text' || msg.content[0].error != null) return unavailable(response.status);
      const answer = msg.content[0].text;
      if (typeof answer !== 'string' || !answer.trim() || answer.length > 1024) return unavailable(response.status);
      return { success: true, status: 200, model, answer: answer.trim() };
    } catch {
      return { ...unavailable(), issue: deadline?.aborted ? '请求超时。' : '无法连接账号实例或读取响应。' };
    }
    finally { if (typeof release === 'function') release(); }
  };
}

function settings(config) {
  if (config?.enabled !== true || config.authorized !== true) return null;
  const { intervalMs, maxRequestsPerRun, threshold = 3, pairs } = config;
  if (!bounded(intervalMs, 60_000, 2_147_483_647) || !bounded(maxRequestsPerRun, 2, 256) ||
      !bounded(threshold, 2, questions.length) || !Array.isArray(pairs) || !bounded(pairs.length, 1, 128)) return null;
  const seen = new Set();
  const rows = [];
  for (const pair of pairs) {
    const { target, control, model } = pair ?? {};
    if (!validId(target) || !validId(control) || target === control || !modelId(model)) return null;
    const key = JSON.stringify([target, model]);
    if (seen.has(key)) return null;
    seen.add(key);
    rows.push({ target, control, model, next: 0, wrong: 0 });
  }
  return { intervalMs, maxRequestsPerRun, threshold, rows };
}

// At most one question per pair per round. Nothing from user traffic is sampled.
// Unknown or ambiguous results break the streak; only a definite wrong integer
// following a successful independent control on that exact question counts.
export function createQualityMonitor({ config, eligible, probe, quarantine, capture = () => null, schedule = setTimeout, cancel = clearTimeout } = {}) {
  const options = settings(config);
  const controller = new AbortController();
  const { signal } = controller;
  let timer, running, started = false, cursor = 0;
  const allowed = ({ target, control, model }) => !signal.aborted && eligible(target, model) === true && eligible(control, model) === true;
  async function round() {
    if (!options || signal.aborted) return;
    const { rows, threshold, maxRequestsPerRun } = options;
    let remaining = maxRequestsPerRun;
    for (let i = 0; i < rows.length && remaining >= 2 && !signal.aborted; i++) {
      const row = rows[cursor];
      cursor = (cursor + 1) % rows.length;
      const { model, target, control } = row;
      const targetStamp = capture(target);
      const controlStamp = capture(control);
      if (row.owner !== targetStamp?.owner || row.controlOwner !== controlStamp?.owner) row.wrong = 0;
      row.owner = targetStamp?.owner;
      row.controlOwner = controlStamp?.owner;
      const unchanged = () => row.owner === capture(target)?.owner && row.controlOwner === capture(control)?.owner;
      const [question, expected] = questions[row.next];
      row.next = (row.next + 1) % questions.length;
      const input = `${question} Reply with just the integer in decimal digits.`;
      const ask = async id => {
        if (!allowed(row) || !unchanged()) return null;
        remaining--;
        const r = await probe({ id, model, input, signal });
        return !signal.aborted && unchanged() && r?.success === true && r.status === 200 && !r.failure && r.model === model &&
          typeof r.answer === 'string' && /^-?\d{1,12}$/.test(r.answer.trim()) ? Number(r.answer.trim()) : null;
      };
      try {
        const baseline = await ask(control);
        const answer = baseline === Number(expected) ? await ask(target) : null;
        row.wrong = answer !== null && answer !== Number(expected) && allowed(row) ? row.wrong + 1 : 0;
        if (row.wrong >= threshold) { row.wrong = 0; quarantine(target, model, ...(targetStamp ? [targetStamp] : [])); }
      } catch { row.wrong = 0; }
    }
  }
  function runOnce() {
    if (!running) running = Promise.resolve().then(round).finally(() => { running = undefined; });
    return running;
  }
  function arm() {
    if (!options || signal.aborted) return;
    timer = schedule(async () => { await runOnce(); arm(); }, options.intervalMs);
    timer?.unref?.();
  }
  return {
    runOnce,
    start() { if (!started) { started = true; arm(); } },
    stop() { controller.abort(); if (timer !== undefined) cancel(timer); return running ?? Promise.resolve(); },
  };
}
