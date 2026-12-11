import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';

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
const limitReasons = new Map(Object.entries({
  upstream_domain_limit: '网关暂缓请求，尚未确认上游限流或额度已恢复',
  quota_exhausted: '该账号的额度尚未恢复',
  usage_limit_reached: '上游报告额度已用完', insufficient_quota: '上游报告可用额度不足',
  local_rpm_limit: '已达到本地每分钟请求数上限', local_tpm_limit: '已达到本地 Token 预算，请检查输出上限',
  account_concurrency_limit: '该账号的并发请求已满',
  rate_limit_exceeded: '上游请求限流', rate_limited: '上游请求限流',
}));

export async function qualityRateLimit(res) {
  const receivedAt = Date.now();
  const header = res.headers['retry-after'];
  const date = typeof header === 'string' ? Date.parse(header) : NaN;
  const seconds = typeof header === 'string' && /^\d+$/.test(header) ? Number(header)
    : date > receivedAt && new Date(date).toUTCString() === header ? Math.ceil((date - receivedAt) / 1000) : undefined;
  let retryAfter = Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
  let reason;
  const maxBytes = 16 * 1024;
  // Never forward raw error messages. Keep the 429 and any valid header even on a stalled or malformed body.
  const timer = setTimeout(() => res.destroy(), 1000).unref();
  try {
    if ((!res.headers['content-encoding'] || res.headers['content-encoding'] === 'identity') &&
        !(Number(res.headers['content-length']) > maxBytes)) {
      const chunks = [];
      let size = 0;
      for await (const chunk of res) {
        size += Buffer.byteLength(chunk);
        if (size > maxBytes) break;
        chunks.push(Buffer.from(chunk));
      }
      if (size && size <= maxBytes) {
        const error = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))?.error;
        reason = limitReasons.get(error?.code) ?? limitReasons.get(error?.type);
        // Some quota responses provide a reset in the JSON body but no Retry-After header.
        for (const wait of [error?.resets_in_seconds, Number.isSafeInteger(error?.resets_at) ? error.resets_at - Math.floor(receivedAt / 1000) : null]) {
          if (Number.isSafeInteger(wait) && wait > 0 && wait <= 8.64e12) retryAfter = Math.max(retryAfter ?? 0, wait);
        }
      }
    }
  } catch { /* Only the structured, bounded diagnostic is optional. */ }
  finally { clearTimeout(timer); res.destroy(); }
  return {status:429, ...(retryAfter !== undefined && {retryAfter}),
    error: (reason ?? '测试请求受限') + '（HTTP 429）。' + (retryAfter ? `请至少等待 ${retryAfter} 秒后再试。` : '请稍后再试。')};
}

export async function answer(send, model, input, timeout, maxOutputTokens) {
  try {
    const res = await send(JSON.stringify({ model, input, stream: true, store: false, tools: [], max_output_tokens: maxOutputTokens }), timeout);
    if (res.statusCode === 429) return await qualityRateLimit(res);
    if(res.statusCode!==200 || !/^text\/event-stream\b/i.test(res.headers['content-type']||'')) {
      res.destroy(); throw new Error('响应状态 '+res.statusCode);
    }
    res.setEncoding('utf8');
    let buffer='', size=0, delta='', confirmed=false;
    for await(const chunk of res) {
      size+=Buffer.byteLength(chunk);
      if(size>4*1024*1024) throw new Error('响应超过大小限制');
      buffer+=chunk;
      let m;
      while((m=/\r?\n\r?\n/.exec(buffer))) {
        const data=buffer.slice(0,m.index).split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
        buffer=buffer.slice(m.index+m[0].length);
        if(!data || data==='[DONE]') continue;
        const e=JSON.parse(data);
        if (e.response?.model) {
          if (e.response.model !== model) throw new Error('返回模型与指定模型不一致，已停止评测。');
          confirmed = true;
        }
        if(e.type==='response.output_text.delta') delta+=e.delta;
        if(e.type==='response.completed' && e.response?.status==='completed') {
          if (!confirmed) throw new Error('响应未标明模型，无法确认测试模型。');
          const text=e.response.output?.filter(i=>i.type==='message' && i.role==='assistant').flatMap(i=>i.content||[]).filter(c=>c.type==='output_text').map(c=>c.text).join('') || delta;
          if(!text.trim()) throw new Error('没有收到答案');
          return {text};
        }
        if(e.type==='response.incomplete' && e.response?.incomplete_details?.reason==='max_output_tokens')
          throw new Error('输出额度已用完，未收到完整答案');
        if(['response.failed','response.incomplete','error'].includes(e.type)) {
          const code=e.response?.error?.code ?? e.error?.code ?? e.code;
          throw new Error('模型未完成回答（'+(/^[a-z_0-9]{1,64}$/i.test(code||'') ? code : e.type)+'）');
        }
      }
    }
    throw new Error('响应提前结束');
  } catch(e) { return {error:e.message}; }
}

// Short-lived, account-bound proof shared only by the two local services.
function proofFile(root,key) {
  return join(root,'.quality-'+createHash('sha256').update(key).digest('hex'));
}
export function publishProbe(root,key,id,expires) {
  const path = proofFile(root,key);
  writeFileSync(path,JSON.stringify({id,expires}),{flag:'wx',mode:0o600});
  return () => unlinkSync(path);
}
export function lookupProbe(root,key,path,now) {
  if (!/^quality[.][a-f0-9]{64}$/.test(key) || !['/v1/models','/v1/responses'].includes(path)) return;
  try {
    const p=JSON.parse(readFileSync(proofFile(root,key),'utf8'));
    if (p.expires > now) return p.id;
  } catch(e) { if(e.code !== 'ENOENT') throw e; }
}

export const requiredQualityModel = 'gpt-6.2-sol';
export function qualityModel(models) {
  return models.includes(requiredQualityModel) ? requiredQualityModel : undefined;
}
