import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { answer, diagnosticQuestions, qualityModel } from './quality.mjs';

function stream(events) {
  const frames = events.map(e => 'data: '+JSON.stringify(e)+'\r\n\r\n').join('');
  return async () => Object.assign(Readable.from([frames.slice(0,9),frames.slice(9)]),
    { statusCode:200, headers:{'content-type':'text/event-stream'} });
}
const textDelta = {type:'response.output_text.delta',delta:'19'};
function rejection(body, headers = {}) {
  return async () => Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode: 429, headers: { 'content-type': 'application/json', ...headers },
  });
}

test('quality 429 distinguishes gateway and upstream limits without exposing upstream text', async () => {
  for (const [code, label] of [
    ['upstream_domain_limit', /网关.*确认/], ['quota_exhausted', /账号.*额度/],
    ['usage_limit_reached', /上游.*额度/], ['insufficient_quota', /上游.*额度/],
    ['local_rpm_limit', /本地.*请求数/], ['local_tpm_limit', /本地.*Token/],
    ['account_concurrency_limit', /并发/], ['rate_limit_exceeded', /上游.*限流/],
    ['rate_limited', /上游.*限流/], ['private-unknown', /请求受限/],
  ]) {
    const send = rejection(JSON.stringify({error:{code, message:'private-marker'}}), {'retry-after':'17'});
    const result = await answer(send, 'model', 'prompt', 500, 256);
    assert.equal(result.status, 429);
    assert.equal(result.retryAfter, 17);
    assert.match(result.error, label);
    assert.match(result.error, /17 秒/);
    assert.doesNotMatch(result.error, /private/);
    assert.equal(result.text, undefined);
  }
});

test('quality 429 keeps header hints on unreadable bodies and does not invent deadlines', async () => {
  for (const [body, header, encoding] of [
    ['not JSON', 'invalid'], ['x'.repeat(17000), '9'], ['compressed', '9', 'gzip'],
    ['{}', '-1'], ['{}', '0'], ['{}', '1e30'], ['{}', 'Sat, 01 Jan 2000 00:00:00 GMT'],
  ]) {
    const r = await answer(rejection(body, {'retry-after':header, 'content-encoding':encoding}), 'model', 'q', 500, 256);
    assert.equal(r.status, 429);
    assert.equal(r.retryAfter, ['0','9'].includes(header) ? Number(header) : undefined);
    assert.match(r.error, /请求受限/);
    assert.doesNotMatch(r.error, /not JSON|compressed|xxxx/);
  }
  const date = new Date(Date.now() + 30_000).toUTCString();
  const r = await answer(rejection('{}', {'retry-after':date}), 'model', 'q', 500, 256);
  assert.ok(r.retryAfter >= 28 && r.retryAfter <= 30);
});

test('disabled account 429 refines the original captured hold and reports only bounded evidence', async () => {
  const stamp = {owner:'test-owner'};
  for (const size of [10, 17000]) {
    let captured, refined;
    const health = {
      capture:()=>stamp, readSnapshot:()=>({storageOK:true,faults:[]}), allowed:()=>true,
      beginLimit(id,model,initial,attempt) { captured=attempt; return failure=>{ refined=failure; }; },
    };
    const body = JSON.stringify({error:{code:'usage_limit_reached',resets_in_seconds:45,message:'private'.repeat(Math.ceil(size/7))}});
    const response = await rejection(body,{'retry-after':'7'})();
    response.setTimeout = () => {};
    const ask = diagnosticQuestions({id:'example',owner:stamp.owner,model:'model',health,now:Date.now,
      current:()=>true,exhausted:()=>false,send:async()=>response});
    const result = await ask('prompt',500);
    assert.equal(captured,stamp);
    assert.equal(refined.reason,'quota');
    assert.equal(result.status,429);
    assert.equal(result.retryAfter,size===10 ? 45 : 7);
    assert.match(result.error,size===10 ? /上游.*额度/ : /请求受限/);
    assert.doesNotMatch(result.error,/private/);
  }
});

test('an interrupted numeric answer is not scored', async () => {
  const result = await answer(stream([textDelta]),'model','prompt',500,256);
  assert.ok(result.error);
  assert.equal(result.text,undefined);
});
test('only the completed assistant answer is returned', async () => {
  const final = {type:'response.completed',response:{model:'model',status:'completed',output:[
    {type:'message',role:'assistant',content:[{type:'output_text',text:'21'}]}]}};
  const result = await answer(stream([textDelta,final]),'model','prompt',500,256);
  assert.deepEqual(result,{text:'21'});
});

test('reasoning consumes the full output allowance before any answer', async () => {
  const event = {type:'response.incomplete',response:{status:'incomplete',incomplete_details:{reason:'max_output_tokens'},usage:{output_tokens:256,output_tokens_details:{reasoning_tokens:256}}}};
  const r = await answer(stream([event]),'fixture','prompt',500,8192);
  assert.match(r.error,/输出额度已用完/);
  assert.equal(r.text,undefined);
});

test('only the exact target is eligible, regardless of catalog order', () => {
  const ids = ['gpt-image-2','codex-auto-review','gpt-6-luna','gpt-6.1-sol','gpt-6.2-sol-preview'];
  assert.equal(qualityModel(ids), undefined);
  assert.equal(qualityModel([]), undefined);
  assert.equal(qualityModel([...ids,'gpt-6.2-sol']), 'gpt-6.2-sol');
  assert.equal(qualityModel(['gpt-6.2-sol',...ids]), 'gpt-6.2-sol');
});

test('a mismatched or unidentified response cannot supply a score', async () => {
  for (const model of ['gpt-6-luna', undefined]) {
    const final = {type:'response.completed',response:{model,status:'completed'}};
    const result = await answer(stream([textDelta,final]),'gpt-6.2-sol','prompt',500,256);
    assert.match(result.error,/模型/);
    assert.equal(result.text,undefined);
  }
});
