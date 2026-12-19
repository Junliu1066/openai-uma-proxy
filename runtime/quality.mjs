import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseEvidence } from '../pool/response-metadata.mjs';
import { failureOf } from '../pool/health.mjs';
import { createPolicy } from '../pool/policy.mjs';

// A disabled account has no gateway listener. Its temporary executor may serve
// the catalog, but each physical generation needs fresh fixed-route admission.
export function diagnosticQuestions({root, id, owner, model, health, now, current, exhausted, send}) {
  const policy = createPolicy({root,now});
  return async (question, timeout) => {
    const stamp = health.capture(id);
    if (!owner || stamp.owner !== owner || !current()) return {error:'账号或工作区已变化，未发题。',status:409};
    const {storageOK, faults} = health.readSnapshot({scopeQuota:true});
    if (!storageOK) return {error:'健康状态不可用，未发题。',status:503};
    if (faults.some(f=>f.reason==='rate' || f.reason==='quota' && !f.accountOnly) || exhausted()) {
      return {error:'限流或额度尚未确认恢复，未发题。',status:429};
    }
    if (!policy.permits(id,'fixed') || !health.allowed(id,model)) return {error:'账号或模型暂停中，未发题。',status:409};
    const release = policy.observationSlot(id);
    if (!release) return {error:'账号正在使用，未发题。',status:429};
    try {
      const dispatch = async (body, ms) => {
        const denied = policy.spend({id,path:'/v1/responses',body:Buffer.from(body)});
        if (denied) throw new Error(denied.message);
        return send(body,ms);
      };
      const onRateLimit = async res => {
        const at = now(), initial = failureOf(429,null,res.headers,at);
        const finish = health.beginLimit(id,model,initial,stamp,at);
        let failure = initial, error;
        try {
          const parts = []; let size = 0;
          res.setTimeout(3000,()=>res.destroy());
          for await (const part of res) {
            if ((size += part.length) > 65536) throw new Error('超出错误正文上限');
            parts.push(part);
          }
          const evidence = parseEvidence(Buffer.concat(parts));
          failure = failureOf(429,evidence,res.headers,at);
          if (canDescribe(res.headers, size)) error = evidence?.error;
        } catch { /* Preserve the HTTP hold even for malformed or interrupted bodies. */ }
        finally {
          res.destroy();
          if (finish) finish(failure); else health.recordFailure(id,model,failure,stamp);
        }
        return describeLimit(res.headers, error, at);
      };
      return await answer(dispatch,model,question,timeout,8192,(event,headers)=>{
        const signal = failureOf(200,event,headers,now());
        if (signal) health.recordFailure(id,model,signal,stamp);
        return signal;
      },onRateLimit);
    } finally { release(); }
  };
}

export const questions = [
  '不使用任何外部工具，只回答一个十进制整数。黑色袋子里有苹果味、桃子味、西瓜味糖果。三种口味的圆糖分别有7、9、8颗，五角星糖分别有7、6、4颗。可以凭手感选择形状，活动前要决定总数。至少取多少颗能保证得到不同形状的苹果味和桃子味糖各一颗？任一形状搭配均可。',
  '创建一个完整 HTML，用内联 SVG 绘制鹈鹕骑自行车的 2D 动画。使用 SVG 自身的动画，样式写在 SVG 内。只输出 HTML，不引用外部资源。'
];
const objectRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const answerRecord = value => objectRecord(value) &&
  (typeof value.text === 'string' || typeof value.error === 'string') &&
  (value.text == null || typeof value.text === 'string') &&
  (value.error == null || typeof value.error === 'string');
export function qualityFile(root,id,kind,value) {
  const file = join(root, 'accounts', id, 'quality-'+kind+'.json');
  if (value === undefined) {
    try {
      const record = JSON.parse(readFileSync(file,'utf8'));
      if (!objectRecord(record) || typeof record.grade !== 'string' ||
          (record.model != null && typeof record.model !== 'string') ||
          (record.at != null && !Number.isFinite(record.at)) ||
          (record.until != null && !Number.isFinite(record.until)) ||
          (record.legacyHold != null && typeof record.legacyHold !== 'boolean') ||
          (kind === 'status' && record.owner != null && record.owner !== '' &&
            (typeof record.owner !== 'string' || !/^[a-f0-9]{64}$/.test(record.owner))) ||
          (kind === 'result' && (!answerRecord(record.first) || !answerRecord(record.second)))) {
        throw new Error('Invalid quality record');
      }
      return record;
    }
    catch (e) { if(e.code==='ENOENT') return null; throw e; }
  }
  const tmp = file+'.'+randomUUID();
  writeFileSync(tmp, JSON.stringify(value), {flag:'wx',mode:0o600});
  try { renameSync(tmp,file); } catch(e) { unlinkSync(tmp); throw e; }
}
// A pre-identity restriction cannot be attributed to a newer assessment.
// Keep its deadline across renewals, without exposing any old answers.
export function hasQualityHold(status, owner, time) {
  return status?.until > time && (status.legacyHold === true || !status.owner || !owner || status.owner === owner);
}

// An alias can outlive its original workspace. Only return a matched pair;
// the routing hold itself is evaluated separately, even for legacy records.
export function visibleQuality(root, id, owner, status = qualityFile(root, id, 'status')) {
  if (!owner || !status || (status.owner && status.owner !== owner)) return {};
  if (!status.owner) {
    // A legacy hold must still be visible, but its unscoped answers cannot be shown.
    return { qualityError: '旧质量记录缺少可核实的身份，未显示详情。' };
  }
  const { owner: _owner, ...quality } = status;
  try {
    const result = qualityFile(root, id, 'result');
    if (result?.owner === owner && result.at === status.at && result.model === status.model) {
      const { owner: _resultOwner, ...qualityResult } = result;
      return { quality, qualityResult };
    }
    return { quality };
  } catch { return { quality, qualityError: '无法读取质量测试详情。' }; }
}

const limitReasons = new Map(Object.entries({
  upstream_domain_limit: '网关暂缓请求，尚未确认上游限流或额度已恢复',
  quota_exhausted: '该账号的额度尚未恢复',
  usage_limit_reached: '上游报告额度已用完', insufficient_quota: '上游报告可用额度不足',
  local_rpm_limit: '已达到本地每分钟请求数上限', local_tpm_limit: '已达到本地 Token 预算，请检查输出上限',
  account_concurrency_limit: '该账号的并发请求已满',
  rate_limit_exceeded: '上游请求限流', rate_limited: '上游请求限流',
}));

function describeLimit(headers, error, receivedAt) {
  const header = headers['retry-after'];
  const date = typeof header === 'string' ? Date.parse(header) : NaN;
  const seconds = typeof header === 'string' && /^\d+$/.test(header) ? Number(header)
    : date > receivedAt && new Date(date).toUTCString() === header ? Math.ceil((date - receivedAt) / 1000) : undefined;
  let retryAfter = Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
  const reason = limitReasons.get(error?.code) ?? limitReasons.get(error?.type);
  const reset = Number.isSafeInteger(error?.resets_at) ? error.resets_at - Math.floor(receivedAt / 1000) : null;
  for (const wait of [error?.resets_in_seconds, reset]) {
    if (Number.isSafeInteger(wait) && wait > 0 && wait <= 8.64e12) retryAfter = Math.max(retryAfter ?? 0, wait);
  }
  return {status:429, ...(retryAfter !== undefined && {retryAfter}),
    error: (reason ?? '测试请求受限') + '（HTTP 429）。' + (retryAfter ? `请至少等待 ${retryAfter} 秒后再试。` : '请稍后再试。')};
}

// Health evidence may be larger; never expose raw messages or expand the diagnostic limit.
function canDescribe(headers, size) {
  return size <= 16 * 1024 && !(Number(headers['content-length']) > 16 * 1024) &&
    (!headers['content-encoding'] || headers['content-encoding'] === 'identity');
}

export async function qualityRateLimit(res) {
  const receivedAt = Date.now();
  let error;
  const timer = setTimeout(() => res.destroy(), 1000).unref();
  try {
    if (canDescribe(res.headers, 0)) {
      const chunks = [];
      let size = 0;
      for await (const chunk of res) {
        size += Buffer.byteLength(chunk);
        if (!canDescribe(res.headers, size)) break;
        chunks.push(Buffer.from(chunk));
      }
      if (size && canDescribe(res.headers, size)) error = parseEvidence(Buffer.concat(chunks, size))?.error;
    }
  } catch { /* A damaged body cannot invalidate the HTTP limit or its header. */ }
  finally { clearTimeout(timer); res.destroy(); }
  return describeLimit(res.headers, error, receivedAt);
}

export async function answer(send, model, input, timeout, maxOutputTokens, onFailure, onRateLimit = qualityRateLimit) {
  try {
    const res = await send(JSON.stringify({ model, input, stream: true, store: false, tools: [], max_output_tokens: maxOutputTokens }), timeout);
    if (res.statusCode === 429) return await onRateLimit(res);
    if(res.statusCode!==200 || !/^text\/event-stream\b/i.test(res.headers['content-type']||'')) {
      res.destroy();
      throw new Error('响应状态 '+res.statusCode);
    }
    res.setEncoding('utf8');
    let buffer='', size=0, delta='', confirmed=false, completed;
    for await(const chunk of res) {
      size+=Buffer.byteLength(chunk);
      if(size>4*1024*1024) throw new Error('响应超过大小限制');
      buffer+=chunk;
      let m;
      while((m=/\r?\n\r?\n/.exec(buffer))) {
        const data=buffer.slice(0,m.index).split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
        buffer=buffer.slice(m.index+m[0].length);
        if(!data || data==='[DONE]') continue;
        let e;
        try { e=parseEvidence(data); } catch { throw new Error('模型响应格式无效。'); }
        if (e?.error || e?.response?.error || ['response.failed','error'].includes(e?.type)) {
          const signal=onFailure?.(e,res.headers);
          if (['rate','quota'].includes(signal?.reason)) return {error:'账号请求受限，请等待冷却后再评测。',status:429};
          throw new Error('模型未完成回答。');
        }
        if (completed) throw new Error('模型返回了冲突的结束事件。');
        if (e.response?.model) {
          if (e.response.model !== model) throw new Error('返回模型与指定模型不一致，已停止评测。');
          confirmed = true;
        }
        if(e.type==='response.output_text.delta') delta+=e.delta;
        if(e.type==='response.completed' && e.response?.status==='completed') {
          if (!confirmed) throw new Error('响应未标明模型，无法确认测试模型。');
          const text=e.response.output?.filter(i=>i.type==='message' && i.role==='assistant').flatMap(i=>i.content||[]).filter(c=>c.type==='output_text').map(c=>c.text).join('') || delta;
          if(!text.trim()) throw new Error('没有收到答案');
          completed = {text};
        }
        if(e.type==='response.incomplete' && e.response?.incomplete_details?.reason==='max_output_tokens')
          throw new Error('输出额度已用完，未收到完整答案');
        if(e.type==='response.incomplete') {
          const code=e.response?.error?.code ?? e.error?.code ?? e.code;
          throw new Error('模型未完成回答（'+(/^[a-z_0-9]{1,64}$/i.test(code||'') ? code : e.type)+'）');
        }
      }
    }
    if (completed && !buffer.trim()) return completed;
    throw new Error('响应提前结束');
  } catch(e) { return {error:e.message}; }
}

// Short-lived, account-bound proof shared only by the two local services.
function proofFile(root,key) {
  return join(root,'.quality-'+createHash('sha256').update(key).digest('hex'));
}
export function publishProbe(root,key,id,expires,guard) {
  const path = proofFile(root,key);
  writeFileSync(path,JSON.stringify({id,expires,guard}),{flag:'wx',mode:0o600});
  return () => unlinkSync(path);
}
export function lookupProbe(root,key,path,now,validate) {
  if (!/^quality[.][a-f0-9]{64}$/.test(key) || !['/v1/models','/v1/responses'].includes(path)) return;
  try {
    const p=JSON.parse(readFileSync(proofFile(root,key),'utf8'));
    if (p.expires > now && (p.guard === undefined || validate?.(p.id, p.guard))) return p.id;
  } catch(e) { if(e.code !== 'ENOENT') throw e; }
}

export const requiredQualityModel = 'gpt-6.2-sol';
export function qualityModel(models) {
  return models.includes(requiredQualityModel) ? requiredQualityModel : undefined;
}
