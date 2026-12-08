import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { answer, qualityModel } from './quality.mjs';

function stream(events) {
  const frames = events.map(e => 'data: '+JSON.stringify(e)+'\r\n\r\n').join('');
  return async () => Object.assign(Readable.from([frames.slice(0,9),frames.slice(9)]),
    { statusCode:200, headers:{'content-type':'text/event-stream'} });
}
const textDelta = {type:'response.output_text.delta',delta:'19'};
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
