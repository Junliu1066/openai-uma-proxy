import { createCredentials } from './credentials.js';
import { createDashboard, faultSummary, quotaWarning } from './dashboard.js';
import { boundedRead, createRefreshChannel, createUsageChannel, refreshBatch, sampleTime } from './refresh-channel.js';
import { createLaunchController } from './launch.js';
import { createAccountSwitcher, createCycleReader, cycleDisplay, quotaWindows, windows } from './account-switcher.js';

const $ = id => document.getElementById(id);
function setTheme(light) {
  const scheme = light ? 'light' : 'dark';
  document.documentElement.dataset.theme = scheme;
  $('color-scheme').content = scheme;
  const label=light?'切换到深色':'切换到浅色';
  $('theme').setAttribute('aria-label',label);$('theme').title=label;
  $('theme').querySelector('path').setAttribute('d',light?'M21 13A9 9 0 1 1 11 3a8 8 0 0 0 10 10Z':'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0');
}
try {setTheme(localStorage.getItem('codex-color-mode')==='light')} catch {setTheme(false)}
$('theme').onclick=()=>{
  setTheme(document.documentElement.dataset.theme!=='light');
  try{localStorage.setItem('codex-color-mode',document.documentElement.dataset.theme)}catch{/* This session still works without storage. */}
};
function menu(open){
  $('rail').classList.toggle('open',open);
  $('menu').setAttribute('aria-expanded',String(open));
  $('menu').setAttribute('aria-label',open?'收起导航':'打开导航');
  if(open)$('rail').querySelector('[aria-current]')?.focus();
}
$('menu').onclick=()=>menu(!$('rail').classList.contains('open'));
$('rail').addEventListener('click',event=>{if(event.target.closest('a'))menu(false)});
window.addEventListener('hashchange',()=>menu(false));
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&$('rail').classList.contains('open')&&!document.querySelector('dialog[open]')){menu(false);$('menu').focus()}
});
document.addEventListener('click',event=>{if(!event.target.closest('#rail,#menu,dialog'))menu(false)});
const selected = new Set();
let snapshot;
let csrf;
let busy = false;
let signingOut = false;
let activeAccount;

function notice(id, text = '', error = false) {
  $(id).textContent = text;
  $(id).dataset.error = String(error);
}
async function api(path, body, signal) {
  const headers = { 'X-Admin-Request': '1' };
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body), cache: 'no-store', signal });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && csrf && !signal?.aborted) { signingOut = true; location.reload(); }
    if (response.status === 401 && path === '/api/session' && !body) return null;
    throw Object.assign(new Error(result.error?.message ?? `操作失败（HTTP ${response.status}）`), { code: result.error?.code });
  }
  return result;
}
const action = async (name, ids) => (await api('/api/action', { action: name, ids, ...(['onboard', 'authorize', 'reauthorize'].includes(name) && { browser: $('login-browser').value }) })).details;
const node = (tag, text = '') => Object.assign(document.createElement(tag), { textContent: text });
const button = (label, handler, disabled = false, accessibleName) => {
  const el = node('button', label);
  el.type = 'button'; el.disabled = Boolean(disabled || busy);
  // Row actions repeat across accounts; the accessible name keeps them distinguishable.
  if (accessibleName) el.setAttribute('aria-label', accessibleName);
  el.addEventListener('click', handler);
  return el;
};

let qualityTesting = null;
const qualityErrors = new Map();
const configReads = new Set();
function paintQuality(output,result) {
    output.replaceChildren(node('p',result.model+' · '+new Date(result.at).toLocaleString()),
      node('h3','糖果题 · '+(result.first.error ? '请求失败' : result.grade)),node('pre',result.first.text ?? result.first.error));
    if(result.until>Date.now()) output.append(node('p','静默至 '+new Date(result.until).toLocaleString()));
    output.append(node('h3','鹈鹕骑车动画'));
    const html = result.second.text;
    if (!html) output.append(node('p',result.second.error));
    else {
      const svg = html.match(/<svg\b[\s\S]*?<\/svg\s*>/i)?.[0];
      if (svg) {
        const source = /<svg\s[^>]*\s?xmlns=/.test(svg) ? svg : svg.replace(/<svg\b/i,'<svg xmlns="http://www.w3.org/2000/svg"');
        const qualityPreview = URL.createObjectURL(new Blob([source],{type:'image/svg+xml'}));
        const img = new Image(); img.alt = '鹈鹕骑车动画预览'; img.src = qualityPreview;
        img.onload = () => URL.revokeObjectURL(qualityPreview);
        img.onerror = () => { URL.revokeObjectURL(qualityPreview); img.replaceWith(node('p','SVG 无法预览，请查看原始输出。')); };
        output.append(img);
      } else output.append(node('p','未找到可预览的内联 SVG。'));
      const details = node('details');
      details.append(node('summary','查看原始 HTML'),node('pre',html)); output.append(details);
    }
}
function viewQuality(row) {
  $('quality-title').textContent=displayName(row)+' · 测试结果';
  paintQuality($('quality-output'),row.qualityResult);
  $('quality-dialog').showModal();
}
async function showQuality(row) {
  if (qualityTesting || snapshot.domainLimit?.message || !confirm(`对 ${row.id} 执行 gpt-6.2-sol 降智测试？会发送测试请求，可能消耗额度并产生费用。`)) return;
  const slot = usage.slot(row.id);
  qualityErrors.delete(row.id);
  qualityTesting=row.id; render();
  try {
    const result=await action('quality-test',[row.id]);
    const current=snapshot.accounts.find(r=>r.id===row.id);
    if (current && slot === usage.slot(row.id)) { current.qualityResult=result; current.quality=result; render(); }
    await refresh();
  } catch(e) { if (slot === usage.slot(row.id)) qualityErrors.set(row.id,e.message); }
  finally { qualityTesting=null; render(); }
}
$('quality-close').onclick=()=>$('quality-dialog').close();

function controls() {
  for (const id of ['onboard', 'refresh', 'pool-open']) $(id).disabled = busy;
  $('gateway-action').disabled = busy || snapshot.gateway.external;
  $('pool-issue').disabled = busy || !!poolView?.stale;
  $('pool-view').disabled = busy || !!poolView?.stale;
  $('pool-copy').disabled = busy || !$('pool-key').value;
  const invalidBatch = busy || !selected.size || selected.size > maxBatch;
  for (const id of ['enable', 'disable']) $(id).disabled = invalidBatch;
  $('refresh').disabled = busy || syncing || usageRequests.size > 0;
  $('batch-tag').disabled = invalidBatch || !!snapshot.catalogErrors?.tags;
  $('tag-settings').disabled = busy || !!snapshot.catalogErrors?.tags;
  $('move').disabled = invalidBatch || !!snapshot.catalogErrors?.groups;
  $('account-key').disabled=busy;
  $('batch-actions').hidden=!selected.size;
  $('batch-count').textContent=`已选 ${selected.size} 个账号` + (selected.size > maxBatch ? ' · 每批最多 100 个，请减少选择' : '');
  $('select-all').disabled = busy || !visible.length;
  $('select-all').checked = !!visible.length && selected.size === visible.length;
  $('select-all').indeterminate = selected.size > 0 && selected.size < visible.length;
  const hasKey = snapshot.keys?.some(key => key.id === activeAccount);
  $('issue').textContent = hasKey ? '轮换 API 密钥' : '生成 API 密钥';
  $('issue').disabled = $('load-models').disabled = busy || !activeAccount;
  $('load-models').disabled ||= configReads.has(configView);
  $('load-usage').disabled = busy || !activeAccount || configReads.has(configView) || !usage.slot(activeAccount)?.row.authorized;
  $('issue').disabled ||= !!configView?.stale;
  $('key-view').disabled = busy || !!configView?.stale;
  $('revoke').disabled = busy || !hasKey || !!configView?.stale;
  $('copy').disabled = busy || !$('key').value;
  $('copy-config').disabled = busy || !$('config').value;
}
const ungrouped = { id: '', name: '未分组' };
const groupOf = row => snapshot.groups.find(g => g.members.includes(row.id)) ?? ungrouped;
const displayName = row => row.usage?.email || row.email || row.id;
const maxBatch = 100;
function withinLimit(ids, target = 'status') {
  if (ids.length <= maxBatch) return true;
  notice(target, '一次最多操作 100 个账号，请分批选择。', true);
  return false;
}
const observedLogins = new Map();
const authorizedUsage = new Map();
const activeLogin = login => ['starting', 'running'].includes(login?.phase);
const showingAccounts = () => ['#account-page', '#account-switcher'].includes(location.hash);
let filter = '', visible = [], syncing = false;
const states = { '': '全部', ready: '正常', cooldown: '冷却中', partial: '部分模型暂停', recovering: '待恢复确认', unknown: '调度状态未知', unauthorized: '待授权', expired: '授权异常', stopped: '未启动', disabled: '停用', error: '读取异常' };
function stateOf(row) {
  if (!row.enabled) return 'disabled';
  if (!row.authorized) return 'unauthorized';
  if (row.state !== 'ready') return row.state;
  if (snapshot.domainLimit?.message || row.usage?.limitReached || row.quality?.until > Date.now()) return 'cooldown';
  if (row.qualityError || snapshot.catalogErrors?.tags) return 'unknown';
  if (row.faults?.length) return row.faults.every(f => f.model) ? 'partial' : 'recovering';
  if (errors.has(row.id)) return errors.get(row.id).issue;
  return row.state;
}
function groupOptions(select, all) {
  const old = select.value;
  select.replaceChildren(...(all ? [new Option('全部分组', '*')] : []),
    ...[ungrouped, ...snapshot.groups].map(g => new Option(g.name, g.id)));
  if ([...select.options].some(o => o.value === old) && select.dataset.initialized) select.value = old;
  select.dataset.initialized = '1';
}
let activeGroup;
function renderGroups() {
  const groups = [...snapshot.groups, ungrouped];
  const current = groups.find(g => g.id === activeGroup) ?? groups[0];
  activeGroup = current.id;
  $('create-group').disabled = $('manage-members').disabled = busy || !!snapshot.catalogErrors?.groups;
  $('groups').replaceChildren(...groups.map(g => {
    const members = snapshot.accounts.filter(r => groupOf(r).id === g.id);
    const item = button('', () => {
      activeGroup = g.id; $('member-search').value = ''; renderGroups();
      $('groups').querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
    });
    item.setAttribute('aria-pressed', String(g.id === activeGroup));
    item.append(node('span',g.name),node('span',`${members.filter(r=>stateOf(r)==='ready').length} / ${members.length}`));
    return item;
  }));
  $('manage-members').onclick = () => {
    $('tag-filter').value = '*'; $('group-filter').value = current.id;
    $('filter').value = $('platform').value = filter = ''; location.hash = 'account-page';
  };
  $('group-actions').replaceChildren(); $('group-delete').replaceChildren();
  if (current.id) {
    $('group-actions').append(button('重命名',()=>editGroup('rename',current)),button('＋ 添加成员',()=>editGroup('add',current)));
    $('group-delete').append(button('删除分组',()=>editGroup('delete',current)));
  }
  const rows = snapshot.accounts.filter(r=>groupOf(r).id===current.id);
  $('current-group').textContent = current.name;
  $('current-group').append(node('small',`${rows.length} 个成员 · ${rows.filter(r=>stateOf(r)==='ready').length} 个可用`));
  const search = $('member-search').value.trim().toLowerCase();
  const matches = rows.filter(r=>matchesAccount(r,search));
  $('group-rows').replaceChildren(...matches.map(r=>{
    const line=node('div'), identity=node('strong',displayName(r)), status=node('span',states[stateOf(r)]??'未知');
    identity.append(node('small',r.id)); status.dataset.state=stateOf(r);
    line.append(identity,node('small',r.usage?.planType||'OpenAI'),status,button(current.id?'移出分组':'移动分组',()=>editGroup('move',ungrouped,[r.id])));
    return line;
  }));
  if (!matches.length) $('group-rows').append(node('p',rows.length?'没有匹配的账号':'该分组暂无成员'));
}
$('member-search').oninput=renderGroups;
function matchesAccount(row,search){return [displayName(row),row.email,row.id].some(value=>value?.toLowerCase().includes(search))}
function matchState(row,value){const state=stateOf(row);return !value || (value==='attention'?!['ready','disabled'].includes(state):state===value)}
function editGroup(op, group = ungrouped, ids = []) {
  if (snapshot.catalogErrors?.groups || !withinLimit(ids)) return;
  const naming = ['create','rename'].includes(op);
  $('group-title').textContent = ({create:'新建分组',rename:'重命名分组',delete:'删除分组',move:'移动分组',add:'添加账号到「' + group.name + '」'})[op];
  const members = $('member-list');
  members.hidden = op !== 'add';
  members.replaceChildren();
  if (op === 'add') {
    members.append(node('legend', '选择要移动的账号'));
    for (const row of snapshot.accounts.filter(r => groupOf(r).id !== group.id)) {
      const label = node('label'), box = node('input');
      box.type = 'checkbox'; box.value = row.id;
      label.append(box, node('span', displayName(row) + ' · ' + groupOf(row).name));
      members.append(label);
    }
    if (!members.querySelector('input')) members.append(node('p', '暂无其他可添加的账号。'));
  }
  $('group-detail').textContent = op === 'delete' ? `删除「${group.name}」后，组内账号将移至「未分组」，账号和密钥均保留。` :
    op === 'move' ? `将 ${ids.length} 个账号移至以下分组。` : '';
  $('name-label').hidden = !naming;
  $('group-name').required = naming;
  $('group-name').value = op === 'rename' ? group.name : '';
  $('target-label').hidden = op !== 'move';
  groupOptions($('target'), false);
  $('target').value = group.id;
  $('save-group').textContent = op === 'delete' ? '确认删除' : '保存';
  notice('group-error');
  $('group-form').onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    if (op === 'add') {
      ids = [...members.querySelectorAll('input:checked')].map(box => box.value);
      if (!ids.length) return notice('group-error', '请选择账号。', true);
    }
    if (snapshot.catalogErrors?.groups) return notice('group-error', snapshot.catalogErrors.groups, true);
    if (!withinLimit(ids, 'group-error')) return;
    busy = true; $('save-group').disabled = true;
    try {
      const result = await api('/api/action', { action: 'group-' + (op === 'add' ? 'move' : op), ids,
        group: op === 'move' ? $('target').value : group.id, name: $('group-name').value });
      const previousIds=new Set(snapshot.groups.map(g=>g.id));
      stateReader.stop();
      snapshot.groups = result.details.groups;
      if(op==='create')activeGroup=snapshot.groups.find(g=>!previousIds.has(g.id)&&g.name===$('group-name').value.trim())?.id??activeGroup;
      if(op==='delete')activeGroup='';
      $('member-search').value='';
      selected.clear(); $('group-dialog').close(); notice('status', '分组已更新。');
    } catch (error) { notice('group-error', error.message, true); }
    finally { busy = false; $('save-group').disabled = false; render(); }
  };
  $('group-dialog').showModal();
  if (naming) $('group-name').focus();
}
const noTag = {id:'', name:'未打标签'};
const tagOf = row => snapshot.tags.find(t => t.members.includes(row.id)) ?? noTag;
function tagSummary(t) {
  if (!t.rule) return '普通 · 不限';
  if (!t.rule.enabled) return '暂停调度';
  const priority = {high:'高优先级', normal:'普通', low:'备用', trial:'小量测试'}[t.rule.priority];
  return priority + ' · ' + (t.rule.limit === null ? '不限' : t.rule.limit + ' 次/天/账号');
}
function tagButton(t, handler, label) {
  const el = button(t.id ? t.name : '＋ 标签', handler, !!snapshot.catalogErrors?.tags, label);
  el.className = 'tag-chip';
  el.dataset.tagColor = t.id ? t.rule?.color ?? 'blue' : 'gray';
  el.title = t.name + ' · ' + tagSummary(t);
  return el;
}
const benchmarkNotice = '已通过环境开关启用题库测试。仅「降智」标签账号参与，每 20–60 分钟轮测一个账号，会消耗额度。';
let tagIds = [];
async function saveTag(action, data) {
  const error = $('tag-editor').open ? 'tag-edit-error' : 'tag-error';
  if (busy) return notice(error,'正在处理其他操作，请稍后再试。');
  if (snapshot.catalogErrors?.tags) return notice(error, snapshot.catalogErrors.tags, true);
  if (!withinLimit(data.ids ?? [], error)) return;
  const tagName = data.name?.trim() ?? snapshot.tags.find(t => t.id === data.tag)?.name;
  if (snapshot.benchmarkEnabled && action !== 'delete' && tagName === '降智' &&
      !confirm(`将${data.ids?.join('、') || '该标签下的账号'}纳入题库测试？\n${benchmarkNotice}`)) return;
  busy = true;
  const buttons = document.querySelectorAll('#tag-dialog button:enabled, #tag-editor button:enabled');
  buttons.forEach(el => { el.disabled = true; });
  notice(error,'正在保存标签…');
  try {
    const result = await api('/api/action', {action:'tag-' + action, ...data});
    stateReader.stop();
    snapshot.tags = result.details.tags;
    notice(error);
    $('tag-editor').close();
    if (action === 'move') {
      selected.clear();
      $('tag-dialog').close();
    } else drawTags();
    notice('status','标签已更新。');
  } catch (e) { notice(error,e.message,true); }
  finally {
    buttons.forEach(el => { el.disabled = false; });
    busy = false;
    render();
  }
}
function drawTags() {
  const assigning = tagIds.length > 0;
  $('benchmark-notice').textContent = snapshot.benchmarkEnabled ? benchmarkNotice : '';
  $('tag-title').textContent = assigning ? '设置标签 · ' + tagIds.length + ' 个账号' : '标签设置';
  $('tag-list').replaceChildren();
  for (const t of snapshot.tags) {
    const row = node('div');
    row.className = 'tag-line';
    const assign = () => saveTag('move',{tag:t.id,ids:tagIds});
    const edit = button('编辑',()=>editTag(t));
    edit.disabled = false;
    if (assigning) {
      const current = tagIds.every(id => t.members.includes(id));
      const choice = button('', assign);
      choice.disabled = false;
      choice.className = 'tag-choice';
      choice.setAttribute('aria-pressed', String(current));
      const name = node('span',t.name);
      name.dataset.tagColor = t.rule?.color ?? 'blue';
      choice.append(name,node('small',tagSummary(t)),node('strong',current ? '✓ 当前' : '选择'));
      row.append(choice,edit);
    } else {
      const chip = tagButton(t,()=>editTag(t));
      chip.disabled = false;
      row.append(chip,node('small',tagSummary(t)),edit);
    }
    $('tag-list').append(row);
  }
  if (!snapshot.tags.length) $('tag-list').append(node('p','还没有标签。新建后即可给账号打标签。'));
  $('clear-tag').hidden = !assigning;
}
function openTags(ids = []) {
  tagIds = ids;
  notice('tag-error');
  drawTags();
  $('tag-dialog').showModal();
}
function editTag(t = noTag) {
  $('tag-edit-title').textContent = t.id ? '编辑标签' : '新建标签';
  $('tag-name').value = t.id ? t.name : '';
  $('tag-color').value = t.rule?.color ?? 'blue';
  $('tag-enabled').value = t.rule?.enabled === false ? 'no' : 'yes';
  $('tag-priority').value = t.rule?.priority ?? 'normal';
  $('tag-limit').value = t.rule?.limit ?? '';
  const requireLimit = () => { $('tag-limit').required = $('tag-priority').value === 'trial'; };
  $('tag-priority').onchange = requireLimit;
  requireLimit();
  notice('tag-edit-error');
  $('delete-tag').hidden = !t.id;
  $('delete-tag').onclick = () => {
    if (confirm('删除「' + t.name + '」？使用该标签的账号将恢复默认调度，原先暂停的账号可能重新接收请求。')) {
      saveTag('delete',{tag:t.id});
    }
  };
  $('tag-form').onsubmit = event => {
    event.preventDefault();
    saveTag(t.id ? 'rename' : 'create',{tag:t.id,name:$('tag-name').value,rule:{
      color:$('tag-color').value,enabled:$('tag-enabled').value === 'yes',
      priority:$('tag-priority').value,limit:$('tag-limit').value === '' ? null : $('tag-limit').valueAsNumber
    }});
  };
  $('tag-editor').showModal();
  $('tag-name').focus();
}
$('tag-settings').onclick = () => openTags();
$('batch-tag').onclick = () => openTags([...selected]);
$('new-tag').onclick = () => editTag();
$('clear-tag').onclick = () => saveTag('move',{tag:'',ids:tagIds});
$('close-tags').onclick = () => $('tag-dialog').close();
$('cancel-tag').onclick = () => $('tag-editor').close();
$('tag-filter').onchange = render;

function openManagedAccount(id) {
  $('filter').value = id; $('tag-filter').value = '*'; $('group-filter').value = '*'; $('platform').value = filter = '';
  if (location.hash === '#account-page') render();
  else location.hash = 'account-page';
}
const vault = createCredentials(api);
const dashboard = createDashboard({ api, refresh: () => pollState(true), authorized: () => signedIn(), snapshot: () => snapshot,
  stateOf, states, groupOf, displayName, openAccount: openManagedAccount,
  openList(value){
    $('filter').value=$('platform').value='';$('tag-filter').value=$('group-filter').value='*';
    filter=value;selected.clear();location.hash='account-page';
  } });
$('state-filter').replaceChildren(...Object.entries({...states,'':'全部状态',attention:'全部异常'}).map(([key,label])=>new Option(label,key)));
$('state-filter').onchange=()=>{filter=$('state-filter').value;selected.clear();render()};
$('reset-accounts').onclick=()=>{selected.clear();openManagedAccount('')};
$('account-key').onclick=()=>$('pool-open').click();
$('unselect').onclick=()=>{selected.clear();render()};
function render() {
  const focused = document.activeElement;
  const accountControl = $('accounts').contains(focused) && focused.getAttribute('aria-label');
  const faultControl = $('accounts').contains(focused) && focused.closest('details')?.dataset.fault;
  const tabIndex = [...$('tabs').children].indexOf(focused);
  const warning = [snapshot.domainLimit?.message, snapshot.catalogErrors?.groups, snapshot.catalogErrors?.tags].filter(Boolean).join(' · ');
  if ($('service-warning').textContent !== warning) notice('service-warning', warning, true);
  syncDialogs();
  const groups = location.hash === '#group-management', accounts = location.hash === '#account-page';
  const switching = location.hash === '#account-switcher';
  const credentials = location.hash === '#credentials';
  vault.display(credentials);
  const page = credentials ? 'credentials' : groups ? 'groups' : accounts ? 'accounts' : switching ? 'switcher' : 'dashboard';
  $('group-page').hidden = !groups; $('account-page').hidden = !accounts;
  $('account-switcher').hidden = !switching; $('dashboard-page').hidden = page !== 'dashboard';
  const loginHost = $(switching ? 'switcher-login' : 'accounts-login');
  const loginPanel = $('login-result');
  if (loginPanel.parentElement !== loginHost) {
    if (loginHost.moveBefore && loginPanel.isConnected) loginHost.moveBefore(loginPanel, null);
    else loginHost.append(loginPanel);
  }
  dashboard.display(page === 'dashboard');
  for (const section of ['dashboard','switcher','groups','accounts','credentials']) {
    const link = $(section + '-nav');
    if (section === page) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  $('accounts-title').textContent = page==='dashboard'?'运行概览':$(page+'-nav').textContent.trim();
  document.title = $('accounts-title').textContent + ' · Codex 网关';
  $('page-tools').hidden=false;
  for (const item of document.querySelectorAll('[data-tools]')) item.hidden=item.dataset.tools!==page;
  const rows = snapshot.accounts;
  $('gateway-state').dataset.running = String(snapshot.gateway.running);
  $('gateway-state').textContent = snapshot.gateway.running ? '网关运行中' : '网关已停止';
  $('gateway-action').textContent = snapshot.gateway.external ? '常驻托管' : snapshot.gateway.running ? '停止网关' : '启动网关';
  const tagFilter = $('tag-filter'), previousTag = tagFilter.value;
  tagFilter.replaceChildren(new Option('全部标签','*'), ...[noTag,...snapshot.tags].map(t => new Option(t.name,t.id)));
  if (tagFilter.dataset.ready && [...tagFilter.options].some(o => o.value === previousTag)) tagFilter.value = previousTag;
  tagFilter.dataset.ready = '1';
  groupOptions($('group-filter'), true);
  const search = $('filter').value.trim().toLowerCase(), group = $('group-filter').value;
  const matches = rows.filter(r => matchesAccount(r,search)
    && (tagFilter.value === '*' || tagOf(r).id === tagFilter.value)
    && (group === '*' || groupOf(r).id === group)
    && (!$('platform').value || $('platform').value === 'OpenAI'));
  visible=matches.filter(r=>matchState(r,filter));
  for (const id of selected) if (!visible.some(r => r.id === id)) selected.delete(id);
  $('tabs').replaceChildren(...[['','全部'],['ready','正常'],['attention','异常'],['disabled','已停用']].map(([value,label])=>{
    const tab=button(`${label} ${matches.filter(r=>matchState(r,value)).length}`,()=>{
      filter=value;selected.clear();render();$('tabs').querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
    });
    tab.setAttribute('aria-pressed',String(filter===value));return tab;
  }));
  $('state-filter').value=filter;
  $('list-count').textContent=`显示 ${visible.length} / ${rows.length} 个账号 · 已入池 ${rows.filter(r=>r.enabled).length} 个`;
  $('reset-accounts').hidden=!(filter||search||group!=='*'||tagFilter.value!=='*'||$('platform').value);
  const expanded = new Set([...$('accounts').querySelectorAll('details[open]')].map(item => item.dataset.fault));
  $('accounts').replaceChildren(...visible.map(accountRow));
  for (const item of $('accounts').querySelectorAll('details')) item.open = expanded.has(item.dataset.fault);
  $('empty').hidden = !!visible.length;
  $('empty').textContent = rows.length ? '没有匹配的账号。' : '还没有账号。点击「接入账号」开始 OpenAI 授权。';
  if (accountControl && accounts) $('accounts').querySelector(`[aria-label="${CSS.escape(accountControl)}"]`)?.focus({ preventScroll:true });
  else if (faultControl) $('accounts').querySelector(`[data-fault="${CSS.escape(faultControl)}"] summary`)?.focus({ preventScroll:true });
  else if (tabIndex >= 0) $('tabs').children[tabIndex]?.focus({ preventScroll:true });
  renderGroups(); controls(); renderLogin();
  if (switching) switcher.render(snapshot, busy);
}
let deletion;
const authorizing = row => snapshot.logins?.some(login => login.id === row.id && ['starting', 'running'].includes(login.phase));

async function confirmRemoval(original) {
  if (busy) return;
  busy = true;
  render();
  try {
    await refresh();
    const row = snapshot.accounts.find(item => item.id === original.id);
    if (!row || !row.removalToken || row.removalToken !== original.removalToken) {
      return notice('status', '账号列表已变化，请核对后重新选择。若仍无法操作，请重新加载页面。', true);
    }
    const login = authorizing(row);
    const stop = row.enabled || row.instance !== 'stopped';
    const name = displayName(row);
    $('remove-title').textContent = '删除账号？';
    const detail = $('remove-detail');
    detail.replaceChildren(node('strong', name === row.id ? name : name + '（' + row.id + '）'));
    if (login) detail.append(node('p', '该账号正在授权。确认后会取消本次授权。'));
    if (stop) detail.append(node('p', '网关会自动停用并停止该账号，正在处理的请求可能中断。'));
    if (row.enabled && !snapshot.accounts.some(r => r.id !== row.id && stateOf(r) === 'ready')) {
      const warning = node('p', snapshot.accounts.some(r => r.id !== row.id && r.enabled)
        ? '其他入池账号目前均未显示为正常。删除后，号池可能暂时无法处理请求。'
        : '这是最后一个已入池账号。删除后，号池将无法处理请求，直到启用其他账号。');
      warning.className = 'remove-warning';
      detail.append(warning);
    }
    detail.append(node('p', '将永久清除该账号在管理台的登录凭证和独立密钥。再次接入需要重新授权。'),
      node('p', '保留调用历史、号池密钥，以及此账号的独立桌面窗口、登录、本地聊天和设置。OpenAI 账号本身会保留。'));
    $('remove-confirm').textContent = login ? '取消授权并删除' : stop ? '停用并删除' : '确认删除';
    $('remove-confirm').onclick = () => { $('remove-dialog').close(); void removeAccount(row); };
    notice('status');
    $('remove-dialog').showModal();
  } catch (error) { notice('status', error.message, true); }
  finally { busy = false; render(); }
}

async function removeAccount(row) {
  if (busy) return;
  const { id, removalToken } = row;
  busy = true;
  const task = deletion = { id, message: '正在删除…' };
  render();
  notice('status', id + ' ' + task.message);
  let timer;
  async function progress() {
    try {
      const message = (await api('/api/removal-progress'))[id];
      if (deletion === task && typeof message === 'string') {
        task.message = message;
        notice('status', id + ' ' + message);
        render();
      }
    } catch {
      if (deletion === task) notice('status', '暂时无法读取删除进度，正在等待操作结果。');
    }
    if (deletion === task) timer = setTimeout(progress, 1500);
  }
  timer = setTimeout(progress, 500);
  let failure;
  try {
    await api('/api/action', { action: 'remove', ids: [id], confirmation: removalToken });
    selected.delete(id);
    errors.delete(id);
    if (activeAccount === id) { activeAccount = undefined; $('key').value = ''; $('config').value = ''; }
    if (loginId === id) loginId = undefined;
  } catch (error) { failure = error.message; }
  finally { deletion = undefined; clearTimeout(timer); }
  try {
    await refresh();
    notice('status', failure || `已删除 ${id}。`, Boolean(failure));
  } catch (error) {
    notice('status', (failure || `已删除 ${id}。`) + ' 列表更新失败，请重新加载。' + error.message, true);
  } finally { busy = false; render(); }
}

const launcher = createLaunchController(api, render);
const switcher = createAccountSwitcher({ tagOf, stateOf, states, authorizing, launcher,
  add: () => run('onboard'), authorize: row => run(row.authorized ? 'reauthorize' : 'authorize', [row.id]),
  showAuthorization: () => $('login-result').focus(), manage: openManagedAccount,
  usageStatus: id => ({ bulk: syncing, pending: id ? usageRequests.has(id) : usageRequests.size > 0,
    error: errors.get(id)?.message }),
  refreshOne: refreshAccountUsage, refreshAll: syncAccounts,
});
const recovering = new Map();
const recoveryErrors = new Map();

function domainBlocksRecovery(id) {
  const limit = snapshot.domainLimit;
  if (!limit?.message) return false;
  // The gateway can explicitly admit the original account's own elapsed
  // rate paired to a model trial. Never let a global banner hide that route.
  const row = snapshot.accounts.find(r => r.id === id);
  return !row || limit.accounts?.length !== 1 || limit.accounts[0] !== id ||
    !!row.recoveryLimit || !row.faults?.some(f => f.reason === 'rate' && !f.pending && !f.probing &&
      Number.isFinite(f.until) && f.until <= Date.now());
}
async function recoverModel(id, model) {
  const key = JSON.stringify([id, model]);
  if (recovering.has(id) || domainBlocksRecovery(id) || !confirm(`测试并恢复 ${id} · ${model}？\n将向该模型发送一次请求，可能消耗额度并产生费用。通过后仅解除对应暂停，其他限制仍有效。`)) return;
  recovering.set(id, model);
  recoveryErrors.delete(key);
  notice('status', id + ' · ' + model + ' 正在测试…');
  render();
  try {
    const result = await api('/api/action', { action: 'recover-model', ids: [id], model });
    if (!result.details?.restored) throw new Error('未能确认恢复。');
    notice('status', id + ' · ' + model + ' 已通过测试并解除暂停。');
  } catch (error) {
    recoveryErrors.set(key, error.message);
    notice('status', id + ' · ' + model + ' · ' + error.message, true);
  } finally {
    try { await refresh(); }
    catch { notice('status', '无法刷新复测状态，请重新加载账号列表。', true); }
    recovering.delete(id);
    render();
  }
}

function appendRecovery(cell, row, model) {
  const key = JSON.stringify([row.id, model]);
  const faults = row.faults.filter(f => !f.model || f.model === model);
  if (row.faults.some(f => f.reason === 'auth') && !canVerifyAuth(row)) return;
  const missing = faults.some(f => f.reason === 'model' && f.recoverable === true);
  if (faults.some(f => f.reason === 'quality' || (f.reason === 'model' && !f.recoverable))) return;
  const paired = faults.some(f => f.reason === 'model' && f.recoverable && f.pairedRate === true);
  if (missing && faults.some(f => !(paired && f.reason === 'rate') &&
      !['model', 'overload', 'temporary', 'connection'].includes(f.reason))) return;
  const testing = recovering.get(row.id) === model || faults.some(f => f.probing || f.pending);
  const limit = row.recoveryLimit;
  const limited = limit && (limit.until === null || limit.until > Date.now());
  const until = Math.max(limit?.until ?? 0, ...faults.map(f => f.until ?? 0));
  const waiting = until > Date.now();
  const blocked = limited || domainBlocksRecovery(row.id) || row.workspaceError || row.qualityError ||
    row.quality?.until > Date.now() || row.usage?.limitReached || row.state === 'unknown' ||
    snapshot.catalogErrors?.tags || tagOf(row).rule?.enabled === false || faults.some(f => f.until === null && f.reason !== 'auth');
  const disabled = recovering.has(row.id) || testing || waiting || blocked || !row.enabled || !row.authorized ||
    row.instance !== 'running' || authorizing(row) || !snapshot.gateway.running;
  const control = button(testing ? '测试中…' : '测试并恢复', () => recoverModel(row.id, model),
    disabled, '测试并恢复 ' + row.id + ' ' + model);
  control.title = '仅向该账号和模型发送一次简短请求，会使用少量额度';
  if (limited && !testing) {
    const retry = limit.until === null ? '' : '，最早 ' + new Date(until).toLocaleString('zh-CN', { hour12: false }) + ' 可测';
    cell.append(node('small', limit.message + retry));
    if (limit.until !== null) control.dataset.limitUntil = String(limit.until);
  } else if (waiting && !testing) {
    control.dataset.retryAt = String(until);
    control.textContent = '冷却中 · ' + Math.ceil((until - Date.now()) / 1000) + ' 秒后可测试';
  }
  cell.append(control);
  if (!disabled) cell.append(node('small', `仅测试 ${model}，可能消耗额度并产生费用。`));
  if (recoveryErrors.has(key)) {
    const warning = node('small', recoveryErrors.get(key));
    warning.setAttribute('role', 'alert');
    cell.append(warning);
  }
}

function canVerifyAuth(row) {
  return row.faults?.length === 1 && row.faults[0].reason === 'auth' && row.faults[0].credentialChanged === true;
}
function accountRow(row) {
  const check = document.createElement('input');
  check.type = 'checkbox'; check.checked = selected.has(row.id);
  check.setAttribute('aria-label', `选择 ${row.id}`);
  check.addEventListener('change', () => { if (check.checked) selected.add(row.id); else selected.delete(row.id); controls(); });
  const selection = node('td'); selection.append(check);
  const name = node('th', displayName(row)); name.scope = 'row';
  name.append(node('small', ['OpenAI', row.usage?.planType, displayName(row) !== row.id ? row.id : ''].filter(Boolean).join(' · ')));
  const membership = node('td');
  membership.append(button(groupOf(row).name, () => editGroup('move', groupOf(row), [row.id]), !!snapshot.catalogErrors?.groups, '移动分组：' + row.id));
  const health = node('td');
  if (row.workspaceError) {
    const warning = node('small', row.workspaceError);
    warning.className = 'workspace-warning';
    health.append(warning);
    if (row.enabled || row.instance !== 'stopped') health.append(node('small', '请先停用账号并等待实例停止。'));
  }
  const shownModels = new Set();
  for (const fault of row.faults ?? []) {
    const details = node('details');
    const time = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
    const scope = fault.model ?? '全部模型';
    const wait = fault.probing ? '正在独立复测' : fault.until === null ? (fault.reason === 'auth' ? (fault.credentialChanged ? '授权已更新，等待验证' : '等待重新授权') : '仍在隔离')
      : fault.until > Date.now() ? time(fault.until) + ' 后可独立复测' : '等待恢复确认';
    details.append(node('summary', scope + ' · ' + faultSummary(fault)), node('small', '首次异常 ' + time(fault.since)),
      node('small', wait));
    const outcome = { pending: '处理中', success: '已成功', failed: '未完成' };
    details.append(node('small', fault.alternate ? '换至 ' + fault.alternate + '，' + outcome[fault.outcome] : '本次未换号'));
    details.dataset.fault = JSON.stringify([row.id, fault.model, fault.reason]);
    health.append(details);
    const probeModel = canVerifyAuth(row) ? 'gpt-6.2-sol' : fault.model ?? (fault.reason === 'connection' ? (row.quality?.model || 'gpt-6.2-sol') : null);
    if (probeModel && !shownModels.has(probeModel)) {
      shownModels.add(probeModel);
      appendRecovery(health, row, probeModel);
    }
  }
  const operations = node('td');
  const group = node('div'); group.className = 'actions';
  const login = snapshot.logins?.find(item => item.id === row.id);
  if (!row.authorized && login?.phase === 'failed' && login.message) health.append(node('small', login.message));
  if (authorizing(row)) group.append(node('span', login?.message || '等待授权完成'));
  else if (!row.authorized && !row.workspaceError) group.append(button('授权账号', () => run('authorize', [row.id]), false, `授权账号：${row.id}`));
  const running = row.instance === 'running';
  group.append(button(running ? (row.external ? '常驻中' : '停止') : '启动',
    () => run(running ? 'stop' : 'start', [row.id]),
    row.external || ['starting','stopping'].includes(row.instance) || (!running && (!row.enabled || !row.authorized)),
    row.external ? `常驻托管：${row.id}` : `${running ? '停止' : '启动'}实例：${row.id}`));
  const config=button('接入配置', () => openConfig(row.id), false, `接入配置：${row.id}`);
  if (row.authorized || row.workspaceError) {
    const renew = button('重新授权', () => run('reauthorize', [row.id]), authorizing(row), `重新授权：${row.id}`);
    if (!canVerifyAuth(row) && (row.state === 'expired' || errors.get(row.id)?.issue === 'expired' ||
        row.faults?.some(fault => fault.reason === 'auth'))) renew.classList.add('reauth-required');
    if (row.enabled || row.instance !== 'stopped') renew.title = '请先停用此账号并停止其实例，再重新授权。';
    group.append(renew);
  }
  operations.append(group);
  group.append(button(qualityTesting===row.id?'测试中…':'降智测试 · 6.2 Sol', () => showQuality(row), !!qualityTesting || !!snapshot.domainLimit?.message || !row.authorized || (row.enabled && !running) || authorizing(row), '降智测试：'+row.id));
  if (qualityErrors.has(row.id)) {
    const warning = node('small', '本次测试失败 · ' + qualityErrors.get(row.id));
    warning.setAttribute('role', 'alert');
    health.append(warning);
  }
  if (row.qualityError) {
    const warning = node('small', row.qualityError);
    warning.setAttribute('role', 'alert');
    health.append(warning);
  }
  if (row.qualityResult) group.append(button('查看结果', () => viewQuality(row), false, '查看结果：'+row.id));
  if (row.quality) {
    const result = row.qualityResult;
    const failure = result?.at === row.quality.at && result?.first?.error;
    const summary = node('small', failure
      ? '测试请求失败 · ' + result.model + ' · ' + failure
      : (row.quality.model || '模型未记录') + ' · ' + row.quality.grade);
    if (failure) summary.dataset.error = 'true';
    health.append(summary);
    if(row.quality.until>Date.now()) health.append(node('small','静默至 '+new Date(row.quality.until).toLocaleString()));
  }
  const progress = deletion?.id === row.id ? deletion.message : row.removing;
  group.append(button(progress || '删除账号', () => confirmRemoval(row), Boolean(progress), progress || `删除账号：${row.id}`));
  const tr = node('tr');
  tr.dataset.id=row.id;tr.dataset.selected=String(check.checked);
  check.addEventListener('change',()=>{tr.dataset.selected=String(check.checked)});
  const tag = tagOf(row);
  membership.append(tagButton(tag, () => openTags([row.id]), '设置标签：' + row.id + '，' + tag.name));
  const auth=authorizing(row)?'授权中':stateOf(row)==='expired'?'需检查授权':row.authorized?'已授权':'待授权';
  const stateLabel=node('span',states[stateOf(row)]??'未知');stateLabel.dataset.state=stateOf(row);
  health.prepend(stateLabel,node('small',`${auth} · ${row.workspaceError?'暂停接入':row.enabled?'已入池':'未入池'}`));
  const more=node('details'), summary=node('summary','更多');
  more.dataset.fault=JSON.stringify([row.id,'operations']);
  summary.setAttribute('aria-label','更多操作：'+row.id);
  more.append(summary,group);operations.append(config,more);
  if(row.state==='expired'||!row.authorized||row.workspaceError||progress)more.open=true;
  const requests=node('td',snapshot.gateway.external?'—':String(row.stats?.requests??0));
  requests.className='requests';requests.title=snapshot.gateway.external?'常驻托管时无本机进程计数':'当前管理进程的请求数';
  tr.append(selection,name,membership,health,usageCell(row),requests,operations);
  return tr;
}
function usageCell(row) {
  const cell = node('td'); cell.className = 'usage';
  const quota = quotaWindows(row.usage);
  for (const [key, label] of windows) {
    const span = quota[key];
    if (!Number.isFinite(span?.usedPercent)) continue;
    const remaining = Math.round((100 - span.usedPercent) * 10) / 10;
    const line = node('div',label+'剩余'), bar = node('progress');
    line.className = quotaWarning(span) ? 'window-head quota-warning' : 'window-head';
    line.append(node('strong',remaining+'%'));
    bar.max=100;bar.value=remaining;bar.setAttribute('aria-label',label+'剩余');
    if(span.resetAt)line.title=resetText(span.resetAt);
    line.append(bar);cell.append(line);
  }
  if (!cell.childElementCount) cell.append(node('span', syncing && row.enabled && row.authorized ? '读取中…' : '—'));
  if (Number.isFinite(sampleTime(row))) cell.append(node('small', '更新 ' + new Date(sampleTime(row)).toLocaleString('zh-CN')));
  if (errors.has(row.id)) {
    const warning = node('small', (row.usage ? '上次数据 · ' : '') + errors.get(row.id).message);
    warning.dataset.error = 'true'; cell.append(warning);
  }
  return cell;
}
const signedIn = () => Boolean(csrf) && !signingOut;
let batchFrame;
const usage = createUsageChannel({
  enabled: signedIn,
  read: async (id, signal) => (await api('/api/action', { action: 'usage', ids: [id] }, signal)).details?.results?.[0],
  changed() {
    if (!syncing) { render(); drainAuthorizedUsage(); return; }
    // Batch workers can finish together. Rebuild the table at most once per
    // frame, while the modal and status still track the current sample.
    if (!batchFrame) batchFrame = requestAnimationFrame(() => {
      batchFrame = undefined;
      if (syncing && signedIn()) render();
    });
  },
});
const { pending: usageRequests, errors } = usage;
const eligible = row => row.enabled && row.authorized && !authorizing(row);
const canSample = () => signedIn() && !document.hidden && showingAccounts();
function requestUsage(id, owner) {
  authorizedUsage.delete(id);
  return usage.request(id, owner);
}
function updateSyncSummary() {
  const failures = snapshot.accounts.filter(row => eligible(row) && errors.has(row.id)).length;
  $('sync').textContent = (failures ? failures + ' 个账号读取失败 · ' : '') +
    new Date().toLocaleTimeString('zh-CN') + ' 检查 · 每 5 分钟刷新';
  if ($('switcher-sync').dataset.error === 'true' && !errors.size) notice('switcher-sync');
}
async function syncAccounts(automatic = false) {
  if (syncing || !canSample() || busy) return;
  if (automatic && !snapshot.accounts.some(row => eligible(row) && usage.due(row.id))) return;
  syncing = true;
  $('sync').textContent = '正在读取账号状态和额度…';
  notice('switcher-sync', '正在刷新已启用且已授权的账号…');
  render();
  try {
    if (!automatic && !await refresh(true)) return;
    const items = snapshot.accounts.filter(row => eligible(row) && (!automatic || usage.due(row.id)))
      .map(row => usage.slot(row.id));
    const checked = [];
    await refreshBatch(items, async slot => {
      const { id } = slot.row;
      if (slot !== usage.slot(id) || !eligible(slot.row) || (automatic && !usage.due(id))) return;
      const result = await requestUsage(id);
      if (result) checked.push({ id, slot, result });
    }, canSample);
    if (!canSample()) return;
    await refresh(true);
    if (!canSample()) return;
    const current = checked.filter(({id, slot}) => slot === usage.slot(id));
    const successes = current.filter(({result}) => !result.error).length;
    const failures = current.filter(({id, result}) => result.error && errors.has(id)).length;
    updateSyncSummary();
    notice('switcher-sync', successes + failures ? `已刷新 ${successes} 个账号${failures ? `，${failures} 个读取失败` : ''}。`
      : items.length ? '' : '没有已启用且已授权的账号。', Boolean(failures));
  } catch (error) {
    if (canSample()) {
      $('sync').textContent = '更新失败';
      notice('switcher-sync', `刷新失败。${error.message}`, true);
    }
  } finally {
    syncing = false;
    if (signedIn()) {
      if ($('sync').textContent === '正在读取账号状态和额度…') { notice('switcher-sync'); updateSyncSummary(); }
      render();
      drainAuthorizedUsage();
    }
  }
}
function observeLogins(logins = [], fromAction = false) {
  const accounts = new Set(snapshot.accounts.map(row => row.id));
  for (const login of logins) {
    if (activeLogin(login) || (fromAction && login.phase === 'done')) {
      observedLogins.set(login.id, login.attemptId);
      if (activeLogin(login)) authorizedUsage.delete(login.id);
    }
    if (!fromAction && !activeLogin(login) && observedLogins.has(login.id)) {
      const attemptId = observedLogins.get(login.id);
      observedLogins.delete(login.id);
      if (login.phase === 'done' && attemptId === login.attemptId && accounts.has(login.id)) {
        errors.delete(login.id);
        authorizedUsage.set(login.id, login.attemptId);
      }
    }
  }
  for (const ids of [observedLogins, authorizedUsage]) {
    if (!fromAction) for (const id of ids.keys()) if (!accounts.has(id) || !logins.some(login => login.id === id)) ids.delete(id);
  }
}
function drainAuthorizedUsage() {
  if (busy || syncing || usageRequests.size || !canSample()) return;
  for (const [id, attemptId] of authorizedUsage) {
    const login = snapshot.logins?.find(item => item.id === id);
    const row = snapshot.accounts.find(account => account.id === id);
    if (!row || login?.phase !== 'done' || login.attemptId !== attemptId) authorizedUsage.delete(id);
    else if (row.authorized) { void requestUsage(id); return; }
  }
}
async function refreshAccountUsage(id) {
  if (busy || syncing || !csrf || signingOut || usageRequests.has(id) || !snapshot.accounts.find(row => row.id === id && row.authorized && !authorizing(row))) return;
  const result = await requestUsage(id);
  if (!result || !canSample()) return;
  if (!result.error) notice('switcher-sync', `${id} 的额度已更新。`);
  else notice('switcher-sync', `${id} 的额度读取失败。`, true);
}
const stateReader = createRefreshChannel({ enabled: signedIn, timeout: 15000,
  read: async signal => ({ started: usage.revision(), next: await api('/api/state', undefined, signal) }),
  publish({ next, started }) {
    if (!Array.isArray(next?.accounts) || !Array.isArray(next.groups) || !Array.isArray(next.tags) || !next.gateway)
      throw new Error('管理服务仍是旧版本，请重新启动管理台后打开新入口。');
    const unchanged = !launcher.hasPendingDesktop() && JSON.stringify(snapshot) === JSON.stringify(next);
    usage.reconcile(next, started);
    snapshot = next;
    notice('state-error');
    if (!syncing) updateSyncSummary();
    if (!unchanged || configView?.switching) applyState(next);
  },
});
function refresh(join = false) { return stateReader.refresh(join); }
async function pollState(restart = false) {
  if (!signedIn() || document.hidden) return;
  try {
    if (await refresh(!restart || busy)) {
      void syncAccounts(true);
      drainAuthorizedUsage();
    }
  } catch (error) {
    notice('state-error', '调度状态更新失败。' + (snapshot ? '当前显示上次读取结果。' : '') + error.message, true);
  }
}
function applyState(next) {
  for (const key of recoveryErrors.keys()) {
    const [id, model] = JSON.parse(key);
    if (!next.accounts.some(row => row.id === id && row.faults?.some(f => !f.model || f.model === model))) recoveryErrors.delete(key);
  }
  launcher.syncDesktop(next.desktopLaunches, next.accounts);
  observeLogins(next.logins);
  $('console').hidden = $('service-control').hidden = false;
  render();
}

let loginId, renderedLogin, cancelling, displayedLoginUrl;
const loginRequests = new Set();
const loginButtons = ['login-default', 'login-private', 'login-incognito', 'login-callback'];
const loginKey = login => login && JSON.stringify([login.id, login.attemptId || login.url]);
function currentLogin() {
  return snapshot?.logins?.find(item => ['starting', 'running'].includes(item.phase))
    ?? snapshot?.logins?.find(item => item.id === loginId);
}
function renderLogin() {
  const login = currentLogin();
  if (login) loginId = login.id;
  const url = login?.phase === 'running' ? login.url || '' : '';
  const canCancel = login?.reauthorizing && login.attemptId && ['starting', 'running'].includes(login.phase);
  const pending = loginRequests.has(loginKey(login));
  $('login-result').hidden = !login;
  $('login-tools').hidden = !url;
  $('login-reauthorize').hidden = !canCancel;
  $('login-cancel').disabled = busy || pending || Boolean(cancelling && cancelling === loginKey(login));
  for (const id of loginButtons) $(id).disabled = pending;
  const identity = loginKey(login);
  if (renderedLogin !== identity || displayedLoginUrl !== url) {
    renderedLogin = identity;
    displayedLoginUrl = url;
    $('login-callback-url').value = '';
    $('login-manual').open = false;
    notice('login-feedback');
  }
  if (!login) return;
  const message = login.message || ({ done: snapshot.accounts.some(row => row.id === login.id && row.enabled) ? '授权成功，已入池。' : '授权成功，账号未入池。可在账号管理中启用。',
    failed: login.reauthorizing ? '重新授权未完成，已保留原授权和账号记录。' : '授权未完成，请在原账号重新授权。',
    starting: '正在生成授权链接…', running: '正在打开登录浏览器…' })[login.phase];
  notice('login-status', login.id + ' · ' + message, login.phase === 'failed');
}
for (const name of loginButtons) $(name).onclick = async () => {
  const login = currentLogin();
  const key = loginKey(login);
  if (loginRequests.has(key) || !login?.url || signingOut) return;
  const matches = () => {
    const current = currentLogin();
    return !signingOut && loginKey(current) === key && current?.url === login.url;
  };
  const manual = name === 'login-callback';
  const input = { action: name, ids: [login.id], state: new URL(login.url).searchParams.get('state') };
  if (manual) {
    input.callback = $('login-callback-url').value.trim();
    if (!input.callback) return notice('login-feedback', '请先粘贴回调地址。', true);
  }
  loginRequests.add(key);
  renderLogin();
  notice('login-feedback', manual ? '正在提交…' : '正在打开浏览器…');
  try {
    await api('/api/action', input);
    if (!matches()) return;
    if (manual) $('login-callback-url').value = '';
    notice('login-feedback', manual ? '已提交，请等待凭证检查。' : (name === 'login-default' ? '已打开系统默认浏览器。' : name === 'login-incognito' ? '已打开隐私浏览器。' : '已打开专属 Chrome。'));
    await refresh();
  } catch (error) { if (matches()) notice('login-feedback', error.message, true); }
  finally {
    loginRequests.delete(key);
    renderLogin();
  }
};
$('login-cancel').onclick = async () => {
  const login = currentLogin();
  const key = loginKey(login);
  if (busy || key === cancelling || loginRequests.has(key) || signingOut || !login?.reauthorizing || !login.attemptId || !activeLogin(login)) return;
  loginRequests.add(key);
  renderLogin();
  notice('login-feedback', '正在取消重新授权…');
  try {
    await api('/api/action', { action: 'cancel-reauthorize', ids: [login.id], attemptId: login.attemptId });
    if (loginKey(currentLogin()) !== key || signingOut) return;
    cancelling = key;
    await refresh();
    if (loginKey(currentLogin()) === key && showingAccounts() && !signingOut) $('login-result').focus();
  } catch (error) { if (loginKey(currentLogin()) === key && !signingOut) notice('login-feedback', error.message, true); }
  finally {
    loginRequests.delete(key);
    renderLogin();
  }
};
async function run(name, ids = []) {
  if (busy) return;
  busy = true; render(); notice('status', '正在执行…');
  try {
    if (name === 'onboard' && snapshot.logins?.some(item => ['starting','running'].includes(item.phase))) {
      await refresh();
      if (currentLogin()?.phase === 'running' || currentLogin()?.phase === 'starting') {
        $('login-result').focus(); notice('status'); return;
      }
    }
    if (['onboard', 'authorize'].includes(name) && !confirm(`授权${ids[0] ?? '新账号'}？\n授权成功后默认加入号池并可接收请求。授权期间停用账号，则不会自动入池。`)) {
      notice('status'); return;
    }
    const details = await action(name, ids);
    if (details?.logins?.length) {
      loginId = details.logins[0].id;
      observeLogins(details.logins, true);
    }
    if (['enable','disable'].includes(name)) selected.clear();
    await refresh();
    if (details?.logins?.length) $('login-result').focus();
    notice('status', details?.alreadyAuthorized ? '已复用此账号的本地授权。' : details?.commands?.map(item => item.command).join(' ') ?? '');
  } catch (error) { notice('status', error.message, true); }
  finally { busy = false; render(); if (name === 'enable') void syncAccounts(true); drainAuthorizedUsage(); }
}

function resetText(iso) {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.valueOf())) return '';
  return `重置于 ${at.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
}
const quotaHistory = $('quota-history');
function resetQuotaHistory() {
  cycleReader.reset();
  quotaHistory.open = false;
  $('quota-history-list').replaceChildren();
  $('quota-history-retry').hidden = true;
  notice('quota-history-status');
}
const cycleReader = createCycleReader({
  account: () => quotaHistory.open ? activeAccount : null,
  fetchCycles: id => boundedRead(signal => api(`/api/quota-cycles?account=${encodeURIComponent(id)}`, undefined, signal), new AbortController()),
  loading() {
    $('quota-history-list').replaceChildren();
    $('quota-history-retry').hidden = true;
    notice('quota-history-status', '正在读取额度历史…');
  },
  show(cycles) {
    const groups = new Map();
    for (const cycle of cycles.toSorted((a, b) => Date.parse(b.resetAt) - Date.parse(a.resetAt))) {
      const view = cycleDisplay(cycle);
      if (!groups.has(view.window)) {
        const section = node('section');
        section.append(node('h4', view.window));
        groups.set(view.window, section);
      }
      const metrics = node('dl');
      for (const [label, value] of view.rows) metrics.append(node('dt', label), node('dd', value));
      groups.get(view.window).append(node('strong', view.reset), metrics);
    }
    $('quota-history-list').replaceChildren(...groups.values());
    notice('quota-history-status', cycles.length ? '' : '此账号尚无额度周期记录。');
  },
  failed() {
    notice('quota-history-status', '未能读取此账号的额度历史。', true);
    $('quota-history-retry').hidden = false;
  },
});
const loadQuotaHistory = cycleReader.load;
quotaHistory.addEventListener('toggle', loadQuotaHistory);
$('quota-history-retry').onclick = loadQuotaHistory;
function renderQuota(usage) {
  $('quota-body').hidden = !usage;
  if (!usage) {
    $('quota-identity').textContent = '尚未读取。额度来自 OpenAI 账号接口，不是本机统计。';
    return;
  }
  const plan = usage.planType ? ` · 套餐 ${usage.planType}` : '';
  const account = snapshot.accounts.find(row => row.id === activeAccount);
  $('quota-identity').textContent = `${usage.email || account?.email || activeAccount}${plan}${usage.limitReached ? ' · 已达限额' : ''}`;
  const quota = quotaWindows(usage);
  for (const [name] of windows) {
    const span = quota[name];
    const known = Number.isFinite(span?.usedPercent);
    $(`${name}-percent`).textContent = known ? `已用 ${span.usedPercent}%${quotaWarning(span) ? ' · 额度预警' : ''}` : '—';
    $(`${name}-bar`).hidden = !known;
    if (known) $(`${name}-bar`).value = span.usedPercent;
    $(`${name}-reset`).textContent = resetText(span?.resetAt);
  }
  const planNames = { chatgptteamplan: 'ChatGPT Team', chatgptplusplan: 'ChatGPT Plus', chatgptproplan: 'ChatGPT Pro' };
  const subscription = usage.subscription;
  $('quota-subscription').textContent = subscription
    ? `${planNames[subscription.plan] ?? subscription.plan ?? '订阅'}${subscription.active ? ' 生效' : ' 未生效'}${subscription.expiresAt ? ` · 到期 ${new Date(subscription.expiresAt).toLocaleDateString('zh-CN')}` : ''}`
    : '订阅信息不可用。';
}
function updateConfig() {
  const model = $('model').value;
  const address = $('base-url').textContent;
  $('config').value = model ? `model_provider = "uma_codex_gateway"\nmodel = ${JSON.stringify(model)}\ndisable_response_storage = true\n\n[model_providers.uma_codex_gateway]\nname = "UMA Codex Gateway"\nbase_url = ${JSON.stringify(address)}\nwire_api = "responses"\nenv_key = "UMA_CODEX_GATEWAY_KEY"` : '';
  controls();
}
let configView, poolView;
const keyVersion = id => (id ? snapshot.keyVersions?.accounts?.[id] : snapshot.keyVersions?.pool) ?? null;
const currentConfig = view => !!view && signedIn() && view === configView && $('connection').open;
const currentPool = view => !!view && signedIn() && view === poolView && $('pool-dialog').open;
function checkVersion(view, field, status) {
  if (!view || view.stale || view.version === keyVersion(view.id)) return;
  view.stale = true;
  $(field).value = '';
  $(field).type = 'password';
  notice(status, '密钥已发生变化。请关闭后重新打开，核对后再操作。', true);
}
function syncDialogs() {
  if (currentPool(poolView)) checkVersion(poolView, 'pool-key', 'pool-status');
  if (!currentConfig(configView)) return;
  const slot = usage.slot(activeAccount);
  if (!slot) { $('connection').close(); return; }
  if (slot !== configView.slot) {
    if (configView.switching) configView.slot = slot;
    else configView = { id: activeAccount, slot, version: keyVersion(activeAccount) };
    resetQuotaHistory(); resetWorkspace();
    $('key').value = ''; $('key').type = 'password';
    $('model').replaceChildren(new Option('尚未读取模型目录', '')); $('model').disabled = true;
    $('config').value = '';
    $('connection-title').textContent = displayName(slot.row) + ' · 接入配置';
    notice('connection-status', '账号状态已变化，请核对当前工作区。');
  }
  checkVersion(configView, 'key', 'connection-status');
  renderQuota(slot.row.usage);
  const error = errors.get(activeAccount)?.message, time = sampleTime(slot.row);
  notice('quota-feedback', [Number.isFinite(time) && '采样 ' + new Date(time).toLocaleString('zh-CN'),
    error && (slot.row.usage ? '显示上次额度 · ' : '') + error].filter(Boolean).join(' · '), Boolean(error));
  if (configView.usageStatus && $('connection-status').textContent === configView.usageStatus && !error) {
    notice('connection-status'); configView.usageStatus = undefined;
  }
}
function openConfig(id) {
  if (configView) usage.cancel(configView.id, configView);
  configView = { id, slot: usage.slot(id), version: keyVersion(id) };
  $('key').type = 'password';
  resetWorkspace();
  resetQuotaHistory();
  activeAccount = id;
  const address = `http://127.0.0.1:${snapshot.gateway.port}/v1`;
  $('base-url').textContent = address;
  $('endpoint').textContent = `${address}/responses`;
  $('connection-title').textContent = `${displayName(snapshot.accounts.find(r => r.id === id))} · 接入配置`;
  $('key').value = '';
  $('key-state').textContent = snapshot.keys?.some(key => key.id === id) ? '已有密钥。轮换立即使旧密钥失效。' : '密钥仅用于此账号。';
  $('model').replaceChildren(new Option('尚未读取模型目录', '')); $('model').disabled = true;
  renderQuota(snapshot.accounts.find(row => row.id === id)?.usage ?? null);
  updateConfig();
  notice('connection-status');
  $('connection').showModal();
  syncDialogs();
  void pollState(true);
}
async function configAction(work, reading = false) {
  const view = configView;
  if (busy || !currentConfig(view) || configReads.has(view)) return;
  if (reading) configReads.add(view);
  else busy = true;
  controls();
  notice('connection-status', '正在执行…');
  try { await work(view.id, view); }
  catch (error) { if (currentConfig(view)) notice('connection-status', error.message, true); }
  // Row actions are rebuilt from the busy flag, so a full render is required to re-enable them.
  finally {
    if (reading) configReads.delete(view);
    else busy = false;
    render();
  }
}

$('load-models').onclick = () => configAction(async (id, view) => {
  $('model').replaceChildren(new Option('尚未读取模型目录', '')); $('model').disabled = true; updateConfig();
  const { details: { results: [result] } } = await boundedRead(signal => api('/api/action', { action:'models', ids:[id] }, signal), new AbortController());
  if (result.status !== 200 || !result.models.length) throw new Error(`未取得模型目录（HTTP ${result.status}）。请检查账号凭据和代理连接后重试。`);
  if (!currentConfig(view)) return;
  $('model').replaceChildren(...result.models.map(model => new Option(model, model)));
  $('model').value = result.models.includes('gpt-6.1-sol') ? 'gpt-6.1-sol' : result.models[0];
  $('model').disabled = false; updateConfig();
  notice('connection-status', !snapshot.accounts.find(row => row.id === id)?.enabled ? '模型目录已读取。账号仍未入池，临时实例已关闭。' : snapshot.gateway.running ? '模型目录已读取。' : '模型目录已读取，接入客户端前还需启动网关。');
}, true);
$('load-usage').onclick = () => configAction(async (id, view) => {
  const result = await requestUsage(id, view);
  if (!currentConfig(view)) return;
  if (!result) { notice('connection-status'); return; }
  if (result.error) {
    view.usageStatus = result.error;
    notice('connection-status', result.error, true);
    return;
  }
  if (quotaHistory.open) void loadQuotaHistory();
  notice('connection-status', '额度已更新。');
  await pollState();
}, true);
$('issue').onclick = () => {
  if (snapshot.keys?.some(key => key.id === activeAccount) && !confirm('轮换会让旧密钥立即失效。继续？')) return;
  configAction(async (id, view) => {
    if (view.stale) return;
    const { details: { keys: [issued] } } = await api('/api/action', { action: 'key-create', ids:[id], expectedVersion: view.version });
    if (currentConfig(view) && !view.stale && issued.id === id) {
      view.version = issued.version ?? null;
      $('key').value = issued.key;
      $('key-state').textContent = '已保存，可随时在此查看或复制。';
      notice('connection-status', '在 UMA 粘贴复制的密钥；Codex CLI 中把它设为 UMA_CODEX_GATEWAY_KEY 环境变量。');
    }
    await refresh();
  });
};
$('revoke').onclick = () => {
  if (!confirm('撤销后，旧密钥不能发起新请求。继续？')) return;
  configAction(async (id, view) => {
    if (view.stale) return;
    await api('/api/action', { action:'key-revoke', ids:[id], expectedVersion:view.version });
    if (currentConfig(view) && !view.stale) {
      view.version = null;
      $('key').value = ''; $('key-state').textContent = '密钥已撤销。'; notice('connection-status');
    }
    await refresh();
  });
};
async function copy(id, message) {
  const view = configView;
  try { await navigator.clipboard.writeText($(id).value); if (currentConfig(view)) notice('connection-status', message); }
  catch { if (currentConfig(view)) notice('connection-status', '复制失败。请检查浏览器的剪贴板权限。', true); }
}
$('copy').onclick = () => copy('key', '密钥已复制。');
$('copy-config').onclick = () => copy('config', 'TOML 已复制，不含密钥。');
$('model').onchange = updateConfig;
$('close-config').onclick = () => $('connection').close();
$('connection').addEventListener('close', () => {
  if ($('connection').open) return;
  usage.cancel(activeAccount, configView);
  resetQuotaHistory();
  const id = activeAccount;
  configView = activeAccount = undefined;
  $('key').value = ''; $('config').value = '';
  if (document.activeElement === document.body && location.hash === '#account-page')
    $('accounts').querySelector(`[aria-label="接入配置：${CSS.escape(id)}"]`)?.focus();
});
$('filter').oninput = $('group-filter').onchange = $('platform').onchange = render;
$('create-group').onclick = () => editGroup('create');
$('cancel-group').onclick = () => $('group-dialog').close();
$('move').onclick = () => editGroup('move', ungrouped, [...selected]);
$('select-all').onchange = () => {
  selected.clear();
  if ($('select-all').checked) for (const r of visible) selected.add(r.id);
  render();
};
window.addEventListener('hashchange', () => {
  if (snapshot) { selected.clear(); render(); window.scrollTo(0,0); void pollState(true); }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (!busy) stateReader.stop(); }
  else void pollState(true);
});
document.addEventListener('close', () => { if (snapshot) void pollState(); }, true);
$('onboard').onclick = () => run('onboard');
$('quick-add').onclick = () => { if (!busy) { location.hash = 'account-page'; void run('onboard'); } };
$('quick-key').onclick = () => $('pool-open').click();
$('quick-copy').onclick = async () => {
  const address = `http://127.0.0.1:${snapshot.gateway.port}/v1`;
  try { await navigator.clipboard.writeText(address); notice('quick-result','已复制：' + address); }
  catch { notice('quick-result','无法写入剪贴板，请手动复制：' + address,true); }
};
$('quick-gateway').onclick = async () => {
  try { await refresh(); notice('quick-result',`${$('gateway-state').textContent} · 端口 ${snapshot.gateway.port}${snapshot.gateway.external ? ' · 常驻托管' : ''}`); }
  catch (error) { notice('quick-result',error.message,true); }
};
function confirmBatch(enable){
  const ids=[...selected];if(!ids.length||busy||!withinLimit(ids))return;
  const impact=enable?'账号将进入号池，常驻服务会接管已授权的账号。':'账号将退出号池，正在处理的请求可能中断。';
  if(confirm(`确认${enable?'启用':'停用'}以下 ${ids.length} 个账号？\n${ids.join('、')}\n${impact}`))void run(enable?'enable':'disable',ids);
}
$('enable').onclick=()=>confirmBatch(true);
$('disable').onclick=()=>confirmBatch(false);
$('gateway-action').onclick = () => run(snapshot.gateway.running ? 'gateway-stop' : 'gateway-start');
$('refresh').onclick = () => syncAccounts();
$('team-fast').onclick = async () => {
  const button = $('team-fast');
  button.disabled = true;
  button.textContent = '正在启用…';
  notice('team-fast-status');
  try {
    const { details } = await api('/api/action', { action: 'set-team-fast', enabled: true });
    notice('team-fast-status', details.configured
      ? `已为 ${details.configured} 个账号启用本机 Fast 默认值；是否生效由上游决定。`
      : '没有找到可核实的 Team 或 Business 账号。');
  } catch (error) { notice('team-fast-status', error.message, true); }
  finally { button.textContent = '启用 Team Fast'; button.disabled = false; }
};

$('remove-cancel').onclick = () => $('remove-dialog').close();
$('pool-open').onclick = () => {
  poolView = { version: keyVersion() };
  $('pool-key').value = ''; $('pool-key').type = 'password';
  $('pool-issue').textContent = snapshot.poolKey?.exists ? '轮换池 Key' : '生成池 Key';
  controls();
  notice('pool-status');
  $('pool-dialog').showModal();
};
$('pool-close').onclick = () => $('pool-dialog').close();
$('pool-dialog').addEventListener('close', () => {
  if ($('pool-dialog').open) return;
  poolView = undefined; $('pool-key').value = ''; controls();
});
$('pool-issue').onclick = async () => {
  const view = poolView;
  if (busy || !currentPool(view) || view.stale || (snapshot.poolKey?.exists && !confirm('轮换会立即使旧池 Key 失效。继续？'))) return;
  busy = true; controls();
  try {
    const { details: { keys: [issued] } } = await api('/api/action', { action:'key-create', ids:[], expectedVersion:view.version });
    if (currentPool(view) && !view.stale) {
      view.version = issued.version ?? null;
      $('pool-issue').textContent = '轮换池 Key';
      $('pool-key').value = issued.key;
      notice('pool-status', '已保存，可随时在此查看或复制。');
    }
    await refresh();
  } catch (error) { if (currentPool(view)) notice('pool-status', error.message, true); }
  finally { busy = false; render(); }
};
async function viewSavedKey(pool) {
  const dialog = $(pool ? 'pool-dialog' : 'connection');
  const field = $(pool ? 'pool-key' : 'key');
  const status = pool ? 'pool-status' : 'connection-status';
  const id = activeAccount;
  const view = pool ? poolView : configView;
  const current = () => (pool ? currentPool(view) : currentConfig(view)) && !view.stale;
  if (busy || !dialog.open || !current()) return;
  busy = true; controls();
  try {
    const { details: { key } } = await api('/api/action', {
      action: 'key-view', ids: pool ? [] : [id], expectedVersion: view.version,
    });
    if (!current()) return;
    field.type = key ? 'text' : 'password'; field.value = key || '';
    notice(status, key ? '' : '没有可查看的完整密钥。旧版只保存摘要，轮换会使旧密钥失效。');
  } catch (error) { if (current()) notice(status, error.message, true); }
  finally { busy = false; render(); }
}
$('pool-view').onclick = () => viewSavedKey(true);
$('key-view').onclick = () => viewSavedKey(false);
for (const [dialog, field] of [['pool-dialog','pool-key'], ['connection','key']]) {
  $(dialog).addEventListener('close', () => { if (!$(dialog).open) $(field).type = 'password'; });
}
$('pool-copy').onclick = async () => {
  const view = poolView;
  try { await navigator.clipboard.writeText($('pool-key').value); if (currentPool(view)) notice('pool-status', '池 Key 已复制。'); }
  catch { if (currentPool(view)) notice('pool-status', '无法写入剪贴板，请检查浏览器权限。', true); }
};

const tabs = new BroadcastChannel('admin-session');
tabs.onmessage = () => { signingOut = true; location.reload(); };
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

$('signin-form').onsubmit = async event => {
  event.preventDefault();
  $('signin-submit').disabled = true;
  try {
    await api('/api/session', { password: $('admin-password').value });
    $('admin-password').value = '';
    tabs.postMessage('login');
    location.reload();
  } catch (error) {
    notice('signin-status', error.message, true);
    $('signin-submit').disabled = false;
    $('admin-password').select();
  }
};
$('close-admin').onclick = async () => {
  if (signingOut) return;
  signingOut = true;
  stateReader.stop(); usage.stop();
  $('close-admin').disabled = true;
  try {
    await api('/api/logout', {});
    csrf = undefined;
    authorizedUsage.clear();
    observedLogins.clear();
    sessionStorage.setItem('signed-out', '1');
    tabs.postMessage('logout');
    location.replace('/');
  } catch (error) {
    signingOut = false;
    notice('status', '退出失败，请重试。' + error.message, true);
    $('close-admin').disabled = false;
  }
};

async function bootstrap() {
  if (location.hash.startsWith('#entry=')) history.replaceState(null, '', '/');
  const session = await api('/api/session');
  if (!session) {
    notice('signin-status', sessionStorage.getItem('signed-out') ? '已退出管理台。反代服务未受影响，可以关闭此页面。' : '');
    sessionStorage.removeItem('signed-out');
    $('signin-submit').disabled = false;
    $('admin-password').focus();
    return;
  }
  csrf = session.csrf;
  document.body.classList.remove('locked');
  notice('status');
  setInterval(() => pollState(), 10000);
  await pollState();
  setInterval(() => {
    if (!document.hidden && location.hash === '#account-switcher') switcher.updateTimes();
  }, 30000);
  setInterval(() => {
    if (!csrf || signingOut || document.hidden) return;
    if ([...$('accounts').querySelectorAll('button[data-limit-until]')].some(el => Number(el.dataset.limitUntil) <= Date.now())) render();
    for (const control of $('accounts').querySelectorAll('button[data-retry-at]')) {
      const seconds = Math.ceil((Number(control.dataset.retryAt) - Date.now()) / 1000);
      if (seconds <= 0) { render(); break; }
      control.textContent = '冷却中 · ' + seconds + ' 秒后可测试';
    }
  }, 1000);
}
bootstrap().catch(error => {
  notice(csrf ? 'status' : 'signin-status', error.message + ' 请刷新重试。', true);
});

function workspaceOptions(field, data) {
  const options = data.choices.map(item => new Option(item.label + (item.id===data.current ? '（当前）' : ''),item.id));
  field.replaceChildren(new Option('请选择工作区',''),...options);
  field.value = field.id === 'workspace-select' && data.choices.some(item => item.id === data.current) ? data.current : data.preferred;
  for (const [index, item] of data.choices.entries()) {
    if (item.needsLogin) {
      field.options[index + 1].dataset.needsLogin = 'true';
      field.options[index + 1].textContent += '（需重新授权）';
    }
  }
}
function resetWorkspace() {
  $('workspace-select').replaceChildren();
  $('workspace-select').disabled = $('workspace-save').disabled = true;
  $('workspace-list').disabled = false;
  notice('workspace-status');
}
$('workspace-list').onclick = async () => {
  const id = activeAccount, view = configView;
  resetWorkspace();
  $('workspace-list').disabled = true;
  notice('workspace-status','正在通过账号独立出口查询官方工作区…');
  try {
    const {details} = await boundedRead(signal => api('/api/action',{action:'workspace-list',id},signal), new AbortController());
    if (!currentConfig(view)) return;
    workspaceOptions($('workspace-select'),details);
    $('workspace-select').disabled = false;
    $('workspace-select').onchange();
    notice('workspace-status',snapshot.accounts.find(r=>r.id===id)?.enabled ? '切换前请先停用账号。' : '保存前会核对所选工作区和套餐，账号保持停用。');
  } catch (e) { if (currentConfig(view)) notice('workspace-status',e.message,true); }
  finally { if (currentConfig(view)) $('workspace-list').disabled=false; }
};
$('workspace-select').onchange = () => {
  $('workspace-save').textContent = $('workspace-select').selectedOptions[0]?.dataset.needsLogin ? '授权所选工作区' : '切换工作区';
  $('workspace-save').disabled = !$('workspace-select').value || snapshot.accounts.find(r=>r.id===activeAccount)?.enabled;
};
$('workspace-save').onclick = () => configAction(async (id, view) => {
  const workspaceId = $('workspace-select').value;
  $('workspace-list').disabled = $('workspace-select').disabled = $('workspace-save').disabled = true;
  notice('workspace-status','正在核对官方工作区和套餐…');
  let saved = false;
  try {
    const {details} = await api('/api/action',{action:'workspace-switch',id,workspaceId,browser:$('login-browser').value});
    if (!currentConfig(view)) { await refresh(); return; }
    if (details.logins?.length) {
      loginId = details.logins[0].id;
      observeLogins(details.logins, true);
      $('connection').close();
      await refresh();
      notice('status', '请使用原账号登录，并在官方授权页选择刚才指定的工作区。');
      return;
    }
    saved = true;
    usage.invalidate(id);
    const previous = snapshot.accounts.find(row => row.id === id);
    if (previous) { previous.usage = null; delete previous.usageAt; delete previous.usageVersion; }
    resetQuotaHistory(); renderQuota(null);
    view.switching = true;
    await refresh();
    if (!currentConfig(view)) return;
    view.switching = false;
    notice('connection-status');
    notice('workspace-status','已保存 '+details.plan+'，正在读取额度和本地模型目录…');
    const quota = await requestUsage(id, view);
    if (!currentConfig(view)) return;
    const {details:{results:[catalog]}} = await boundedRead(signal => api('/api/action',{action:'models',ids:[id]},signal),new AbortController());
    await refresh();
    if (!currentConfig(view)) return;
    if (catalog.models.length) {
      $('model').replaceChildren(...catalog.models.map(m=>new Option(m,m)));
      $('model').disabled=false;
      updateConfig();
    }
    resetWorkspace();
    const issue = quota?.error || (!catalog.models.length && '未读到本地模型目录');
    notice('workspace-status','已保存 '+details.plan+'，账号仍未入池。'+(issue || '已读取 '+catalog.models.length+' 个本地目录模型。'),Boolean(issue));
  } catch (e) {
    if (currentConfig(view)) {
      view.switching = false;
      resetWorkspace();
      notice('workspace-status',(saved ? '工作区已保存，后续读取失败。' : '')+e.message,true);
    }
  }
});
