import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { boundedRead, createRefreshChannel, createUsageChannel, refreshBatch } from './web/refresh-channel.js';

function sample(at, used, usageScope = 'workspace-a', version = String(at)) {
  return { id:'one', enabled:true, authorized:true, state:'ready', instance:'running', usageAt:at,
    usageScope, usageVersion:version, usage:{ primary:{ windowSeconds:18000, usedPercent:used } } };
}
function setup(initial = sample(10, 40)) {
  let clock = 0;
  const requests = [];
  const channel = createUsageChannel({ now: () => clock, enabled: () => true, changed() {},
    read(id, signal) {
      const task = { id, signal, ...Promise.withResolvers() };
      requests.push(task); return task.promise;
    } });
  const publish = (row, rev = channel.revision(), logins) => channel.reconcile({ accounts:[row], logins }, rev);
  publish(initial);
  return { channel, requests, publish, current: () => channel.slot('one').row, tick: ms => { clock += ms; } };
}

test('状态和历史独立；重复轮询合并，替换后迟到的成功或失败不发布', async () => {
  const tasks = [], values = [];
  const reader = createRefreshChannel({ enabled: () => true, publish: value => values.push(value),
    read() { const task = Promise.withResolvers(); tasks.push(task); return task.promise; } });
  const history = createRefreshChannel({ enabled: () => true, publish: assert.fail, read: () => new Promise(() => {}) });
  const slow = history.refresh(), old = reader.refresh();
  assert.equal(reader.refresh(true), old);
  const failed = reader.refresh(), fresh = reader.refresh();
  tasks[2].resolve('new'); await fresh;
  tasks[1].reject(Error('old')); tasks[0].resolve('old');
  assert.deepEqual(await Promise.all([old,failed]), [false,false]);
  assert.deepEqual(values, ['new']); history.stop(); await slow;
});

test('读取忽略取消时仍按期限结束，不让迟到响应生效', async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const held = Promise.withResolvers();
  const task = boundedRead(() => held.promise, new AbortController());
  deadline.abort(new DOMException('expired','TimeoutError'));
  await assert.rejects(task, /请求超时/); held.resolve('late');
});

test('合并同身份手动和自动读取；从成功完成时起计五分钟，旧 state 不覆盖', async () => {
  const { channel, requests, publish, current, tick } = setup();
  const rev = channel.revision();
  const first = channel.request('one');
  assert.equal(first, channel.request('one'));
  tick(400000); requests[0].resolve(sample(20, 70)); await first;
  publish(sample(10, 15), rev); assert.equal(current().usage.primary.usedPercent, 70);
  publish(sample(11, 20)); assert.equal(current().usageAt, 20);
  tick(299999); assert.equal(channel.due('one'), false);
  tick(1); assert.equal(channel.due('one'), true);
});

test('新 state 使在途旧成功及旧失败过期；同毫秒版本不回放', async () => {
  const { channel, requests, publish, current } = setup();
  const first = channel.request('one'); publish(sample(11, 44));
  requests[0].resolve(sample(10, 33)); assert.equal(await first, null);
  const second = channel.request('one'); publish(sample(11, 55, 'workspace-a', 'new'));
  requests[1].reject(Error('obsolete')); assert.equal(await second, null);
  publish(sample(11, 44)); assert.equal(current().usage.primary.usedPercent, 55);
  assert.equal(channel.errors.size, 0);
});

test('同一 ID 换工作区或授权轮次不共用任务，旧任务清理不能删新任务', async () => {
  const { channel, requests, publish, current } = setup();
  const old = channel.request('one'); publish(sample(1, 0, 'workspace-b'));
  const fresh = channel.request('one'); requests[0].resolve(sample(25, 99));
  assert.equal(await old, null); assert.equal(requests[0].signal.aborted,true);
  assert.equal(channel.request('one'), fresh); requests[1].resolve(sample(3, 11, 'workspace-b')); await fresh;
  assert.equal(current().usage.primary.usedPercent,11);
  const changed = channel.request('one'); publish(sample(1, 0, 'workspace-b'), channel.revision(), [{id:'one',phase:'done',attemptId:'new'}]);
  requests[2].reject(Error('late')); assert.equal(await changed, null);
  assert.equal(channel.errors.size, 0);
});

test('关闭再打开配置时只取消该窗口拥有的读取，不取消已合并的自动任务', async () => {
  const { channel, requests, current } = setup();
  const view = {}, reopened = {};
  const old = channel.request('one', view); channel.cancel('one', view);
  const fresh = channel.request('one', reopened); requests[1].resolve(sample(12, 16)); await fresh;
  requests[0].resolve(sample(13, 90)); assert.equal(await old,null); assert.equal(current().usageAt,12);
  const shared = channel.request('one'); assert.equal(shared, channel.request('one', reopened));
  channel.cancel('one', reopened); assert.equal(requests[2].signal.aborted,false); requests[2].resolve(sample(14, 22)); await shared;
});

test('失败保留同身份数据及时间；相同缓存不解除错误，新样本自动消除并保留限制', async () => {
  const { channel, requests, publish, current, tick } = setup();
  const task = channel.request('one'); requests[0].resolve({ id:'one', usage:null, error:'503' }); await task;
  assert.equal(current().usageAt,10); assert.equal(current().usage.primary.usedPercent,40);
  publish(sample(10, 40)); assert.equal(channel.errors.get('one').message,'503');
  tick(30000); assert.equal(channel.due('one'), true);
  publish({ ...sample(12, 8), state:'partial' }); assert.equal(channel.errors.size,0); assert.equal(current().state,'partial');
});

test('拒绝其他工作区和旧版本失败；同账号限流等待期内不自动重试', async () => {
  const { channel, requests, current, tick } = setup();
  const foreign = channel.request('one'); requests[0].resolve(sample(21, 99, 'other'));
  assert.equal(await foreign,null); assert.equal(current().usageAt,10);
  const old = channel.request('one'); requests[1].resolve({...sample(8, 10),error:'old'});
  assert.equal(await old,null); assert.equal(channel.errors.size,0);
  const limited = channel.request('one'); requests[2].resolve({id:'one',issue:'cooldown',error:'wait'});
  assert.equal((await limited).error,'wait'); tick(299999); assert.equal(channel.due('one'),false);
  tick(1); assert.equal(channel.due('one'),true);
});

test('兼容旧版无元数据响应，失败可手动重试，非本账号结果不覆盖', async () => {
  const { channel, requests, current } = setup({ id:'one', enabled:true, authorized:true });
  const first = channel.request('one'); requests[0].resolve({id:'two',usage:{}}); assert.ok((await first).error);
  const retry = channel.request('one'); requests[1].resolve({id:'one',usage:{primary:{usedPercent:0}}}); await retry;
  assert.equal(current().usage.primary.usedPercent,0); assert.equal(channel.errors.size,0);
});

test('慢账号不阻塞余下账号，固定并发上界，隐藏即停止取新项', async () => {
  const gate = Promise.withResolvers(), started = [];
  let active = 0, maxActive = 0, visible = true;
  const task = refreshBatch(Array.from({length:110}, (_, i) => i), async id => {
    maxActive = Math.max(maxActive, ++active); started.push(id);
    if (!id) await gate.promise;
    if (id === 104) visible = false;
    active--;
  }, () => visible);
  await flush(); assert.equal(started.length,105); assert.ok(maxActive <= 4);
  gate.resolve(); await task;
});

// Exercise the shipped module with a minimal in-memory DOM, synthetic account
// and an allowlisted fake fetch. No browser, credentials, network, or timers.
test('轮询在弹窗及编辑时不抢焦点；切页、恢复可见、错误清理及密钥轮次', async t => {
  const html = await readFile(new URL('./web/index.html', import.meta.url),'utf8');
  class Element extends EventTarget {
    dataset = {}; children = []; classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
    textContent = ''; value = ''; attributes = new Map();
    constructor(tag, id) { super(); this.tagName = tag.toUpperCase(); this.id = id; }
    get options() { return this.children; }
    get childElementCount() { return this.children.length; }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); if (this.tagName === 'SELECT') this.value = nodes[0]?.value ?? ''; }
    append(...nodes) { this.children.push(...nodes); for (const node of nodes) if (typeof node === 'object') node.parentElement = this; }
    prepend(...nodes) { this.children.unshift(...nodes); }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    removeAttribute(key) { this.attributes.delete(key); }
    getAttribute(key) { return this.attributes.get(key); }
    contains(node) { return this === node || this.children.some(child => child.contains?.(node)); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? new Element('button'); }
    querySelectorAll(selector) {
      return this.children.flatMap(node => node.tagName ? [...(node.tagName === selector.toUpperCase() ? [node] : []), ...node.querySelectorAll(selector)] : []);
    }
    focus() { document.activeElement = this; }
    showModal() { this.open = true; this.focus(); }
    close() { this.open = false; this.dispatchEvent(new Event('close')); }
    isEqualNode() { return false; }
    click() { if (!this.disabled) { this.dispatchEvent(new Event('click')); this.onclick?.(); } }
  }
  const elements = new Map([...html.matchAll(/<([a-z0-9]+)\b[^>]*?\bid="([^"]+)"/gi)].map(([,tag,id]) => [id,new Element(tag,id)]));
  const get = id => elements.get(id);
  const document = Object.assign(new Element('document'), { getElementById:get, createElement: tag => new Element(tag),
    createElementNS: (_,tag) => new Element(tag), documentElement:new Element('html'), body:new Element('body') });
  document.activeElement = document.body;
  const window = Object.assign(new EventTarget(), { scrollTo() {} });
  const location = { hash:'#account-page' }, calls = [], prompts = [], intervals = new Map();
  let state = { accounts:[sample(1,20)], groups:[], tags:[], gateway:{ running:true }, keys:[], keyVersions:{accounts:{},pool:null} };
  let quota = sample(2,30), keyView, confirmResult = false;
  const mock = {
    window, document, location, CSS:{ escape:String }, BroadcastChannel:class {},
    Option: class extends Element { constructor(text,value) { super('option'); this.textContent = text; this.value = value; } },
    requestAnimationFrame: fn => setImmediate(fn),
    setInterval(fn, ms) { intervals.set(ms, fn); return ms; },
    confirm(message) { prompts.push(message); return confirmResult; },
    async fetch(url, options) {
      const json = data => ({ ok:true, json:async () => structuredClone(data) });
      if (url === '/api/session') return json({csrf:'synthetic'});
      if (url === '/api/state') return json(state);
      if (url.startsWith('/api/dashboard?')) return new Promise(() => {});
      assert.equal(url,'/api/action');
      const body = JSON.parse(options.body); calls.push(body);
      if (body.action === 'usage') return json({details:{results:[quota]}});
      if (body.action === 'key-view') return json({details:await keyView.promise});
      if (body.action === 'key-create') {
        state.keys = [{id:'one'}]; state.keyVersions.accounts.one = 'ver';
        return json({details:{keys:[{id:'one',key:'fixture',version:'ver'}]}});
      }
      if (body.action === 'key-revoke') { state.keys = []; state.keyVersions.accounts = {}; return json({}); }
      assert.fail(body.action);
    },
  };
  for (const [key,value] of Object.entries(mock)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{ configurable:true,value });
    t.after(() => { if (descriptor) Object.defineProperty(globalThis,key,descriptor); else delete globalThis[key]; });
  }
  let clock = 0;
  t.mock.method(Date, 'now', () => clock);
  await import('./web/app.js'); await flush();
  const tick = async () => { await intervals.get(10000)(); await flush(); };
  const byLabel = label => get('accounts').querySelectorAll('button').find(b => b.getAttribute('aria-label') === label);
  const open = async () => { byLabel('接入配置：one').click(); await flush(); };
  assert.equal(get('state-error').textContent,'');
  assert.equal(calls.length,1); assert.equal(get('switcher-sync').textContent,'已刷新 1 个账号。');
  await open(); assert.equal(get('fiveHour-percent').textContent,'已用 30%');
  assert.equal(get('quota-identity').textContent, 'one');
  get('workspace-select').value = 'draft'; get('workspace-select').focus();
  state.accounts = [sample(3,35)]; await tick();
  assert.equal(get('fiveHour-percent').textContent,'已用 35%'); assert.equal(get('workspace-select').value,'draft');
  assert.equal(document.activeElement,get('workspace-select'));
  quota = {id:'one',error:'fixture-failure'}; get('load-usage').click(); await flush();
  assert.match(get('quota-feedback').textContent,/fixture-failure/);
  state.accounts = [sample(4,42)]; await tick();
  assert.doesNotMatch(get('quota-feedback').textContent,/fixture-failure/); assert.equal(get('connection-status').textContent,'');
  keyView = Promise.withResolvers(); get('key-view').click(); get('connection').close();
  keyView.resolve({key:'late'}); await flush(); await open(); assert.equal(get('key').value,'');
  get('issue').click(); await flush(); assert.equal(calls.at(-1).expectedVersion,null); assert.equal(get('key').value,'fixture');
  confirmResult = true; get('revoke').click(); await flush(); assert.equal(calls.at(-1).expectedVersion,'ver');
  get('connection').close(); confirmResult = false;
  state.accounts[0].faults = [{ reason:'auth', credentialChanged:true, until:null, message:'授权异常' }]; await tick();
  const before = calls.length;
  byLabel('测试并恢复 one gpt-6.2-sol').click(); byLabel('降智测试：one').click(); get('onboard').click(); await flush();
  assert.match(prompts.at(-3),/费用/); assert.match(prompts.at(-2),/费用/); assert.match(prompts.at(-1),/默认加入号池/);
  assert.equal(calls.length,before);
  state.domainLimit = {message:'共享限制'}; await tick(); assert.equal(byLabel('测试并恢复 one gpt-6.2-sol').disabled,true);
  state.accounts[0].faults.push({reason:'quality', until:null}); await tick(); assert.equal(byLabel('测试并恢复 one gpt-6.2-sol'),undefined);
  state.domainLimit.accounts = ['one'];
  state.accounts[0].faults = [{ reason:'rate', until:0 }, { reason:'model', model:'sol', until:0, recoverable:true, pairedRate:true }];
  await tick(); assert.equal(byLabel('测试并恢复 one sol').disabled,false);
  state.accounts[0].recoveryLimit = {message:'另一项限制', until:null};
  await tick(); assert.equal(byLabel('测试并恢复 one sol').disabled,true);
  location.hash = '#dashboard'; window.dispatchEvent(new Event('hashchange')); await flush();
  clock += 300000; state.accounts = [sample(5,10)]; await tick();
  assert.equal(calls.length,before); assert.match(get('dash-pool').querySelectorAll('button')[0].title,/90%/);
  document.hidden = true; location.hash = '#account-page'; window.dispatchEvent(new Event('hashchange')); await tick();
  assert.equal(calls.length,before); quota = sample(6,56); document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange')); await flush(); assert.equal(calls.length,before + 1);
  get('filter').value = 'one'; get('filter').focus(); await tick();
  assert.equal(get('filter').value,'one'); assert.equal(document.activeElement,get('filter')); assert.equal(calls.length,before + 1);
});
