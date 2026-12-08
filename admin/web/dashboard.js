import { quotaWindows, windows } from './account-switcher.js';

export function quotaWarning(span, now = Date.now()) {
  return Number.isFinite(span?.usedPercent) && span.usedPercent >= 80 &&
    (!span.resetAt || Date.parse(span.resetAt) > now);
}

const $ = id => document.getElementById('dash-' + id);
const reasons = {
  pinned:'必须沿用原账号，暂不可用', fixed:'指定账号', new:'选择账号', stay:'沿用任务账号', default:'沿用当前账号', warning:'额度预警，继续使用',
  reserve:'为新任务避开低额度账号', low:'预计即将耗尽，换号', empty:'额度耗尽，换号',
  unavailable:'原账号不可用，换号', retry:'故障换号重试', parent:'沿用上次响应账号',
  owner_legacy:'旧绑定没有身份记录', owner_missing:'没有找到续接记录', owner_ambiguous:'无法唯一匹配续接记录',
  owner_changed:'续接身份与原记录不符', owner_unavailable:'暂时无法读取账号身份',
  missing_parent:'旧记录未区分归属原因', conflict:'任务标识冲突', storage:'绑定读写失败', busy:'等待原账号空闲',
};
const failureLabels = {
  quota_exhausted:'额度已耗尽，等待官方刷新', quota_state_unavailable:'额度状态暂不可读',
  task_busy:'原账号并发已满', unknown_response_owner:'无法确认续接归属', identity_unavailable:'账号身份暂不可核验',
  task_conflict:'聊天与响应不匹配', binding_unavailable:'无法读写任务绑定',
  instance_key_rejected: '账号实例拒绝接入密钥，请核对本地配置',
  model_not_found: '请求的模型不可用，请核对所选模型',
  upstream_header_timeout: '等待账号实例响应头超时',
  upstream_error: '账号实例连接或响应异常',
  client_aborted: '客户端连接提前关闭',
  incomplete: '响应未完整结束',
};
export function historyRouteLabel(routeReason) {
  const [source, detail] = (routeReason ?? '').split('/');
  const evidence = {seed:'新关联',tool:'工具关联',reply:'回复匹配'}[source];
  const reason = reasons[detail ?? source] ?? '—';
  return { inferred: Boolean(evidence), label: evidence ? evidence + ' · ' + reason : reason };
}
const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};
const format = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const n = (v, unit = '') => Number.isFinite(v) ? format.format(v) + unit : '—';
const pct = v => Number.isFinite(v) ? n(v * 100, '%') : '—';
const seconds = v => Number.isFinite(v) ? n(v < 1000 ? v : v / 1000, v < 1000 ? ' ms' : ' s') : '—';
const cover = (m, key) => `覆盖 ${n(m?.coverage?.[key])} / ${n(m?.requests)} 次`;
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
function costLine(m) {
  const amount = m?.estimatedUsd;
  const value = !Number.isFinite(amount) ? '—' : amount > 0 && amount < 0.01 ? '< $0.01' : '≈ ' + usd.format(amount);
  const excluded = Number.isInteger(m?.pricedRequests) ? m.requests - m.pricedRequests : null;
  const line = el('small', 'API 估值 ' + value + (excluded > 0 ? ` · ${n(excluded)} 次未计入` : ''), 'token-estimate');
  line.title = '按标准短上下文文本价格估算，未包含特殊费率及工具费用。模型未知或用量明细不完整的请求不计入。';
  return line;
}
const empty = text => el('p', text, 'dash-empty');
const rangeNames = { today: '今日', yesterday: '昨日', '7d': '近 7 天', '30d': '近 30 天' };
const fields = ['range','grain','platform','group','model'];

function table(headers, rows, label) {
  if (!rows.length) return empty('当前条件下无记录');
  const wrap = el('div', null, 'dash-table'), t = el('table'), tr = el('tr');
  wrap.tabIndex = 0; wrap.setAttribute('role','region'); wrap.setAttribute('aria-label',label);
  for (const head of headers) { const th = el('th', head); th.scope = 'col'; tr.append(th); }
  t.createTHead().append(tr);
  const body = t.createTBody();
  for (const row of rows) {
    const r = body.insertRow();
    for (const item of row) r.insertCell().textContent = item ?? '—';
  }
  wrap.append(t); return wrap;
}
function replace(id, children) {
  const host = $(id);
  if (host.children.length !== children.length || children.some((c,i) => !c.isEqualNode(host.children[i]))) host.replaceChildren(...children);
}
function metrics(data, state, stateOf) {
  const m = data?.summary, all = data?.allTime, rows = state.accounts;
  const range = rangeNames[$('range').value];
  const keys = Array.isArray(state.keys) && typeof state.poolKey?.exists === 'boolean' ? state.keys.length + Number(state.poolKey.exists) : null;
  const entries = [
    ['可用账号', `${rows.filter(a => stateOf(a) === 'ready').length} / ${rows.length}`, '当前可用 / 已登记'],
    ['API 密钥', n(keys), '当前固定密钥与号池密钥'],
    [range + '请求', n(m?.requests), `失败 ${n(m?.failures)} · 未知 ${n(m?.unknown)}`],
    ['请求成功率', pct(m?.successRate), `成功 ${n(m?.successes)} / 已确认 ${n(m ? m.successes + m.failures : null)}`],
    ['平均首字延迟', seconds(m?.avgTtftMs), cover(m,'ttft')],
    [range + ' Token', n(m?.totalTokens), cover(m,'usage'), costLine(m)],
    ['累计 Token', n(all?.totalTokens), `历史${cover(all,'usage')}`, costLine(all)],
    ['平均响应时间', seconds(m?.avgDurationMs), cover(m,'duration')],
    ['Token 流速', n(m?.tps,' t/s'), cover(m,'tps')],
    ['缓存命中率', pct(m?.cacheHitRate), cover(m,'cacheHit')],
  ];
  replace('metrics', entries.map(([name,value,note,cost]) => {
    const box = el('div'), dd = el('dd', value); dd.title = value;
    box.append(el('dt',name), dd, ...(cost ? [cost] : []), el('small',note)); return box;
  }));
}
function pool(state, helpers) {
  const { stateOf, states, groupOf, displayName, openAccount } = helpers;
  const rows = state.accounts, counts = el('dl',null,'pool-counts');
  for (const [name,val] of [['已登记',rows.length],['已入池',rows.filter(r=>r.enabled).length],['运行中',rows.filter(r=>r.instance==='running').length],['异常',rows.filter(r=>!['ready','disabled'].includes(stateOf(r))).length]]) {
    const box=el('div'); box.append(el('dt',name),el('dd',n(val))); counts.append(box);
  }
  const check=state.events?.find(e=>e.action==='uma-compat');
  const label=check ? 'UMA '+(check.version ?? '')+' · '+({
    checking:'正在检查会话关联',ok:'本地会话关联测试通过',review:'需要复查会话关联，运行请求未被阻断'
  }[check.outcome]) : '选择账号可进入账号管理。';
  const cells = el('div',null,'pool-cells'), info=el('p',label,'muted pool-info');
  cells.dataset.compat=label;
  if(check?.outcome==='review') info.style.color='var(--warn)';
  for (const row of rows) {
    const b=el('button',displayName(row)); b.type='button'; b.dataset.state=stateOf(row);
    const remaining = span => Number.isFinite(span?.usedPercent) ? n(100-span.usedPercent,'%') : '—';
    const quota = quotaWindows(row.usage);
    const low = windows.filter(([key]) => quotaWarning(quota[key]));
    const warning = low.length ? '额度预警 · ' + low.map(([key, name]) => `${name}剩余 ${remaining(quota[key])}`).join('，') : '';
    if (warning) b.append(el('strong',' · '+warning));
    const balance = windows.map(([key, name]) => `${name} ${remaining(quota[key])}`).join('，');
    const note=warning+(warning ? ' · ' : '')+`${displayName(row)} · ${groupOf(row).name} · ${states[stateOf(row)] ?? '未知'} · 剩余：${balance}`;
    b.title=note; b.setAttribute('aria-label',note);
    b.onfocus=b.onmouseenter=()=>{info.textContent=note;};
    b.onblur=b.onmouseleave=()=>{info.textContent=label;};
    b.onclick=()=>openAccount(row.id); cells.append(b);
  }
  const host=$('pool');
  if (counts.isEqualNode(host.children[0] ?? null) && cells.isEqualNode(host.children[1] ?? null)) return;
  host.replaceChildren(counts,cells,rows.length ? info : empty('还没有登记账号'));
}
function timeFormatter(window, full=false) {
  return new Intl.DateTimeFormat('zh-CN', { timeZone:window.timeZone, month:'2-digit',day:'2-digit', ...(full || window.grain==='hour' ? {hour:'2-digit',minute:'2-digit',hourCycle:'h23'} : {}) });
}
function svg(tag, attrs) {
  const e=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [k,v] of Object.entries(attrs)) e.setAttribute(k,String(v));
  return e;
}
// Each trace has its own labelled vertical scale; absent buckets interrupt lines.
function trace(label, points, window, fmt, index) {
  const valid=points.filter(p=>Number.isFinite(p.value));
  const row=el('div',null,'trace'); row.dataset.tone=String(index%4);
  const head=el('div',null,'trace-head'); head.append(el('strong',label),el('small',valid.length ? '峰值 '+fmt(Math.max(...valid.map(p=>p.value))) : '无有效测量')); row.append(head);
  if (!valid.length) return row;
  const max=Math.max(1,...valid.map(p=>p.value)), plot=svg('svg',{viewBox:'0 0 400 48',preserveAspectRatio:'none','aria-hidden':'true'});
  const grain=window.grain==='day' ? 86400000 : 3600000;
  const first=window.start, last=Math.max(first+grain,window.end-grain);
  let lastAt=null, path='';
  for (const p of points) {
    if (!Number.isFinite(p.value)) { lastAt=null; continue; }
    const x=2+396*Math.min(1,Math.max(0,(p.at-first)/(last-first))), y=45-40*p.value/max;
    path+=`${lastAt===null || p.at-lastAt>grain*1.5 ? 'M':'L'}${x.toFixed(2)} ${y.toFixed(2)} `;
    const marker=svg('circle',{cx:x,cy:y,r:2}); plot.append(marker); lastAt=p.at;
  }
  plot.prepend(svg('path',{d:path,fill:'none','vector-effect':'non-scaling-stroke'})); row.append(plot); return row;
}
function trends(id, specs, window) {
  const host=$(id), wasOpen=host.querySelector('details')?.open ?? false;
  if (!specs.some(s=>s.points.some(p=>Number.isFinite(p.value)))) return replace(id,[empty('当前条件下无有效测量')]);
  const time=timeFormatter(window), children=specs.map((s,i)=>trace(s.label,s.points,window,s.fmt,i));
  const axis=el('div',null,'trace-head muted'); axis.append(el('small',time.format(window.start)),el('small',time.format(window.end-1))); children.push(axis);
  const details=el('details'); details.open=wasOpen; details.append(el('summary','查看趋势数据'));
  // The large hourly table is only allocated when its disclosure is opened.
  const fill=()=>{
    if (!details.open || details.children.length>1) return;
    const byAt=new Map();
    specs.forEach((s,i)=>s.points.forEach(p=>{ if(!byAt.has(p.at)) byAt.set(p.at,Array(specs.length).fill('—')); byAt.get(p.at)[i]=s.fmt(p.value); }));
    details.append(table(['时间',...specs.map(s=>s.label)], [...byAt].sort(([a],[b])=>a-b).map(([at,vs])=>[time.format(at),...vs]), '趋势数据'));
  };
  details.ontoggle=fill; fill(); children.push(details); replace(id,children);
}
function distribution(models, summary) {
  if (!models.length) return empty('当前条件下无模型调用');
  const list=el('div',null,'distribution');
  for (const model of models) {
    const r=el('div'), name=el('strong',model.model ?? '—'); r.append(name);
    for (const [key,title] of [['requests','请求'],['totalTokens','Token']]) {
      const ratio=Number.isFinite(model[key]) && summary[key]>0 ? model[key]/summary[key] : null;
      const line=el('div',null,'share-row'); line.append(el('small',title));
      const meter=el('progress'); meter.max=1; meter.value=ratio ?? 0; meter.setAttribute('aria-label',title+'占比 '+pct(ratio)); if(ratio===null) meter.hidden=true;
      line.append(meter,el('span',`${n(model[key])} · ${pct(ratio)}`)); r.append(line);
    }
    r.append(costLine(model));
    list.append(r);
  }
  return list;
}
function historyPanels(d) {
  const w=d.window, time=timeFormatter(w,true);
  replace('platforms',[table(['平台','请求','Token','流速 (t/s)','成功率'],d.platforms.map(p=>[p.platform,n(p.requests),n(p.totalTokens),n(p.tps),pct(p.successRate)]),'平台使用统计')]);
  replace('models',[distribution(d.models,d.summary)]);
  const series=(key,label,fmt=n)=>({label,fmt,points:d.trend.map(p=>({at:p.at,value:p[key]}))});
  trends('tokens',[series('inputTokens','输入 Token'),series('outputTokens','输出 Token'),series('cachedTokens','缓存读取 Token'),series('cacheHitRate','缓存命中率',pct)],w);
  trends('requests',[series('requests','请求数'),series('successes','成功数'),series('failures','失败数'),series('unknown','未知数')],w);
  const models=new Map();
  for (const p of d.modelTrend) { if(!models.has(p.model)) models.set(p.model,[]); models.get(p.model).push({at:p.at,value:p.tps}); }
  trends('speed',[...models].map(([model,points])=>({label:(model ?? '未知模型')+' · t/s',fmt:n,points})),w);
  const recent = d.recent.slice(0,10).map(r => {
    const hit = r.inputTokens > 0 && Number.isFinite(r.cachedTokens) ? r.cachedTokens / r.inputTokens : null;
    const status = r.success === null ? '未知' : r.success ? '成功' : '失败' + (r.errorType ? ' · ' + (failureLabels[r.errorType] ?? r.errorType) : '');
    const route = historyRouteLabel(r.routeReason);
    const task = r.task ? (route.inferred ? '推断 ' : '') + r.task : '—';
    return [time.format(r.at),task,r.account ?? '—',r.model ?? '—',route.label,
      n(r.inputTokens),n(r.cachedTokens),pct(hit),n(r.outputTokens),n(r.tps),seconds(r.ttftMs),status];
  });
  replace('recent',[table(['时间','任务','账号','模型','调度原因','输入','命中 Token','命中率','输出','流速 (t/s)','首字延迟','状态'],
    recent,'最近使用记录')]);
  $('window').textContent=`${time.format(w.start)} 至 ${time.format(w.end-1)} · ${w.timeZone}${d.dropped ? ' · 当前统计实例已丢弃 '+n(d.dropped)+' 条记录' : ''}`;
}

export function createDashboard(helpers) {
  let visible=false, data=null, lastSuccess='', generation=0, timer, active=false;
  const state=()=>helpers.snapshot();
  const draw=()=>{ metrics(data,state(),helpers.stateOf); pool(state(),helpers); };
  const clear=()=>{ data=null; lastSuccess=''; $('window').textContent=''; for(const id of ['platforms','models','tokens','speed','requests','recent']) $(id).replaceChildren(); draw(); };
  async function update(refreshState=false) {
    if(!visible || document.hidden || !helpers.authorized()) return;
    const rev=++generation; clearTimeout(timer); active=true;
    $('sync').textContent='正在刷新…'; $('refresh').disabled=true;
    const params=new URLSearchParams(fields.map(f=>[f,$(f).value]));
    try {
      const [d]=await Promise.all([helpers.api('/api/dashboard?'+params),refreshState ? helpers.refresh() : null]);
      if(!visible || rev!==generation) return;
      for(const [key,label] of [['platform','平台'],['group','分组'],['model','模型']]) {
        const values=new Set(d.options[key+'s']);
        if(key==='group') for(const g of state().groups) values.add(g.name);
        const prev=params.get(key); if(prev) values.add(prev);
        const opts=[new Option('全部'+label,''),...[...values].map(v=>new Option(v,v))];
        if(Array.from($(key).options).map(o=>o.value).join('\u0000')!==opts.map(o=>o.value).join('\u0000')) $(key).replaceChildren(...opts);
        $(key).value=prev;
      }
      historyPanels(d); data=d; draw(); lastSuccess=new Date().toLocaleTimeString('zh-CN'); $('sync').dataset.error='false';
      $('sync').textContent=lastSuccess+' 更新 · 每 10 秒刷新';
    } catch(err) {
      if(!visible || rev!==generation) return;
      $('sync').dataset.error='true'; $('sync').textContent=`读取失败：${err.message}${lastSuccess ? ' · 显示 '+lastSuccess+' 的数据' : ''}。可刷新重试。`;
    } finally {
      if(rev===generation) { active=false; $('refresh').disabled=false; if(visible && helpers.authorized()) timer=setTimeout(()=>update(true),10000); }
    }
  }
  $('filters').onchange=()=>{ clear(); void update(); };
  $('refresh').onclick=()=>update(true);
  document.addEventListener('visibilitychange',()=>{ if(!document.hidden && visible && !active) void update(true); });
  return { display(show) {
    if(show) draw();
    if(visible===show) return;
    visible=show; clearTimeout(timer);
    if(show) void update(); else { generation++; active=false; }
  }};
}
