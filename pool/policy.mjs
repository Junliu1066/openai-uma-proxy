import { privateAccess } from './private-access.mjs';
import { lstatSync, mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { validId } from './account-catalog.mjs';
import { policyStore } from './health-store.mjs';

const positive = value => Number.isSafeInteger(value) && value > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value, names) => record(value) && Object.keys(value).every(k => names.includes(k));
const invalid = () => { throw new Error('UMA_GATEWAY_POLICY 配置无效；请检查限额、账号别名与准入状态。'); };
function configFromEnv() {
  if (process.env.UMA_GATEWAY_POLICY === undefined) return {};
  try { return JSON.parse(process.env.UMA_GATEWAY_POLICY); } catch { invalid(); }
}

// This meter reserves local units, not billed upstream tokens. Never retain the body.
function tokenReservation(path, body) {
  if (path === '/v1/models') return 0;
  if (!Buffer.isBuffer(body)) return null;
  let data;
  try { data = JSON.parse(body); } catch { return null; }
  if (!record(data)) return null;
  const chat = path === '/v1/chat/completions';
  const messages = path === '/v1/messages';
  if (!chat && !messages && path !== '/v1/responses') return null;
  const caps = chat ? [data.max_completion_tokens, data.max_tokens].filter(x => x !== undefined) : [messages ? data.max_tokens : data.max_output_tokens];
  const n = chat && data.n !== undefined ? data.n : 1;
  if (caps.length !== 1 || !positive(caps[0]) || !positive(n)) return null;
  const total = body.length + n * caps[0];
  return positive(total) ? total : null;
}

export function createPolicy({ config = configFromEnv(), root, now = Date.now } = {}) {
  if (!fields(config, ['rpm','tpm','accountRpm','accountTpm','accounts'])) invalid();
  for (const key of ['rpm','tpm','accountRpm','accountTpm']) {
    if (Object.hasOwn(config,key) && (!positive(config[key]) || config[key] > 1e9)) invalid();
  }
  const { rpm, tpm, accountRpm, accountTpm } = config;
  const states = Object.hasOwn(config,'accounts') ? new Map() : null;
  if (states) {
    if (!record(config.accounts)) invalid();
    for (const [id,state] of Object.entries(config.accounts)) {
      if (!validId(id) || !['active','observe','blocked'].includes(state)) invalid();
      states.set(id,state);
    }
  }
  const stateOf = id => states ? states.get(id) ?? 'blocked' : 'active';
  const permits = (id,mode) => validId(id) && (mode === 'pool' ? stateOf(id) === 'active' :
    ['fixed','probe'].includes(mode) && stateOf(id) !== 'blocked');
  // Count each physical attempt just once, then enforce both scopes in one transaction.
  const store = root ? policyStore(root) : null;
  let memory = [];
  function spend({ id, path, body }) {
    if (!validId(id)) throw new Error('预算缺少账号');
    if (!rpm && !tpm && !accountRpm && !accountTpm) return null;
    const units = tpm || accountTpm ? tokenReservation(path, body) : 0;
    if (units === null) return {status:400, code:'budget_output_cap_required', message:'TPM 本地预留要求有效的 JSON 和明确的输出 token 上限。'};
    const time = now();
    const expires = Math.ceil(time / 1000) * 1000 + 60_000;
    let denial = null;
    function charge(rows) {
      for (const row of rows) {
        if (!row || !validId(row.id) || !positive(row.expires) || !positive(row.requests) ||
            !Number.isSafeInteger(row.tokens) || row.tokens < 0) throw new Error('预算记录无效');
      }
      const live = rows.filter(row => row.expires > time);
      for (const [scope,r,t] of [[live,rpm,tpm], [live.filter(row => row.id === id),accountRpm,accountTpm]]) {
        if (!r && !t) continue;
        let requests = 1, tokens = units, latest = 0;
        for (const row of scope) {
          requests += row.requests; tokens += row.tokens; latest = Math.max(latest, row.expires);
        }
        if ((r && requests > r) || (t && tokens > t)) {
          denial = {status:429, code:r && requests > r ? 'local_rpm_limit' : 'local_tpm_limit',
            message:'本地账号或网关预算不足；没有通过其他账号重试。'};
          if (latest && !(t && units > t)) denial.retryAfter = Math.ceil((latest - time) / 1000);
          return live;
        }
      }
      const bucket = live.find(row => row.id === id && row.expires === expires);
      if (bucket) { bucket.requests++; bucket.tokens += units; }
      else live.push({id, expires, requests:1, tokens:units});
      return live;
    }
    try {
      if (store) store.change(charge);
      else memory = charge(memory);
    } catch { return {status:503, code:'budget_store_unavailable', message:'预算账本暂不可用；请求没有转发。'}; }
    return denial;
  }
  const localSlots = new Set();
  function observationSlot(id) {
    if (stateOf(id) !== 'observe') return () => {};
    if (localSlots.has(id)) return null;
    const path = root && join(root, `observe-${id}.lock`);
    try {
      if (path) {
        const stat = lstatSync(root);
        if (!stat.isDirectory() || !privateAccess(root,stat,0o700,0o7777)) return null;
        mkdirSync(path, {mode:0o700});
      }
    } catch { return null; }
    localSlots.add(id);
    return () => {
      if (!localSlots.delete(id) || !path) return;
      try { rmdirSync(path); } catch { /* A retained lock keeps the account closed. */ }
    };
  }
  return { permits, stateOf, spend, observationSlot, probeBudget: Boolean((rpm || accountRpm) && (tpm || accountTpm)) };
}
