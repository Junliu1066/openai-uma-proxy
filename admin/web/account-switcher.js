import { launchClients } from './launch.js';

const day = 86400000;
export const windows = [
  ['fiveHour', '5 小时', 5 * 60 * 60, 'primary'],
  ['week', '每周', 7 * 24 * 60 * 60, 'secondary'],
];
const planLabels = new Map([
  ['free', 'Free'], ['go', 'Go'], ['plus', 'Plus'], ['pro', 'Pro'], ['team', 'Team'],
  ['business', 'Business'], ['enterprise', 'Enterprise'], ['edu', 'Edu'],
]);
const dateAndTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' });
const dateOnly = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short' });
const node = (tag, text = '') => Object.assign(document.createElement(tag), { textContent: text });

export function quotaWindows(usage) {
  return Object.fromEntries(windows.map(([key, , duration, fallback]) => {
    const explicit = [usage?.primary, usage?.secondary].find(window => window?.windowSeconds === duration);
    const legacy = usage?.[fallback];
    return [key, explicit ?? (legacy?.windowSeconds == null ? legacy : undefined)];
  }));
}

const metric = (value, suffix = '') => Number.isFinite(value) ? `${value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}${suffix}` : '—';

// The modal can switch accounts while a local history read is in flight.
export function createCycleReader({ account, fetchCycles, loading, show, failed }) {
  let generation = 0;
  return {
    reset() { generation++; },
    async load() {
      const id = account(), serial = ++generation;
      if (!id) return;
      const current = () => serial === generation && id === account();
      loading();
      try {
        const result = await fetchCycles(id);
        if (current()) show(result.cycles);
      } catch { if (current()) failed(); }
    },
  };
}

export function cycleDisplay(cycle) {
  const label = windows.find(([, , duration]) => duration === cycle.windowSeconds)?.[1];
  const kind = cycle.kind === 'primary' ? '主窗口' : '次窗口';
  const at = Date.parse(cycle.resetAt);
  return {
    window: label ? `${label}窗口 · ${kind}` : `${kind}（${metric(cycle.windowSeconds, ' 秒')}）`,
    reset: Number.isFinite(at) ? `${dateAndTime.format(at)} 重置` : '重置时间未知',
    rows: [
      ['已用（首 → 末）', `${metric(cycle.firstUsedPercent, '%')} → ${metric(cycle.lastUsedPercent, '%')}`],
      ['本机 token/百分点', metric(cycle.tokensPerPoint)],
      ['较上一可比周期', Number.isFinite(cycle.changePercent) ? `${cycle.changePercent > 0 ? '+' : ''}${metric(cycle.changePercent, '%')}` : '暂无可比数据'],
    ],
  };
}

function remaining(window) {
  if (!Number.isFinite(window?.usedPercent)) return undefined;
  return Math.round((100 - window.usedPercent) * 10) / 10;
}

function timestamp(value) {
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function countdown(kind, at, now) {
  if (kind === 'subscription') return at > now ? `剩余 ${Math.ceil((at - now) / day)} 天` : '已到期';
  if (at <= now) return '已到重置时间';
  const minutes = Math.ceil((at - now) / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days) return `${days} 天 ${hours % 24} 小时后重置`;
  return hours ? `${hours} 小时 ${minutes % 60} 分钟后重置` : `${minutes} 分钟后重置`;
}

function timeOf(value, kind) {
  const at = timestamp(value);
  if (!Number.isFinite(at)) return node('span', kind === 'reset' ? '' : '—');
  const time = node('time', (kind === 'subscription' ? dateOnly : dateAndTime).format(at));
  time.dateTime = new Date(at).toISOString();
  if (!kind) return time;
  const line = node('span');
  const counter = node('span');
  counter.dataset.countdown = kind;
  line.title=time.textContent;
  line.append(time, kind==='reset'?'':' · ', counter);
  return line;
}

function quotaDisplay(label, window) {
  const value = remaining(window);
  const box = node('div');
  box.className = 'switcher-window';
  const heading = node('div');
  heading.className = 'window-head';
  heading.append(node('span', `${label}剩余`), node('strong', value === undefined ? '—' : `${value}%`));
  box.append(heading);
  if (value !== undefined) {
    const bar = node('progress');
    bar.max = 100;
    bar.value = value;
    bar.dataset.level = value <= 20 ? 'low' : value <= 50 ? 'medium' : 'high';
    bar.setAttribute('aria-label', label + '剩余额度');
    box.append(bar);
  }
  const reset = node('small');
  reset.append(timeOf(window?.resetAt, 'reset'));
  box.append(reset);
  return box;
}

export function createAccountSwitcher({ tagOf, stateOf, states, authorizing, add, authorize, showAuthorization, manage, usageStatus, refreshOne, refreshAll, launcher }) {
  const $ = id => document.getElementById(id);
  const cards = $('switcher-cards');
  const search = $('switcher-search');
  const plan = $('switcher-plan');
  const tag = $('switcher-tag');
  const sort = $('switcher-sort');
  const addButton = $('switcher-add');
  const refreshButton = $('switcher-refresh');
  let latest;

  function rowButton(row, key, label, handler, { blocked = false, waiting = false, primary = false } = {}) {
    const button = node('button', label);
    button.type = 'button';
    button.disabled = blocked;
    button.dataset.switcherAction = `${key}:${row.id}`;
    button.setAttribute('aria-label', `${label}：${row.id}`);
    button.title=label;
    if(!waiting&&key==='codex-desktop'&&label.startsWith('打开')){
      button.textContent='打开桌面版';button.setAttribute('aria-label',`打开桌面版：${row.id} · Codex 桌面版`);
    }
    if(!waiting&&key==='codex-cli')button.textContent='CLI';
    if(['manage','refresh'].includes(key)&&!waiting){
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
      svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
      const path=document.createElementNS(svg.namespaceURI,'path');
      path.setAttribute('d',key==='manage'?'M3 7h5m4 0h9M3 17h9m4 0h5M8 4v6m8 4v6':'M20 4v6h-6M4 20v-6h6M20 10a8 8 0 0 0-15-2m-1 6a8 8 0 0 0 15 2');
      svg.append(path);button.replaceChildren(svg);
    }
    if (primary) button.className = 'primary';
    if (waiting) button.setAttribute('aria-disabled', 'true');
    button.addEventListener('click', () => { if (!blocked && !waiting) handler(); });
    return button;
  }

  function accountCard(row, quota, busy, gateway) {
    const card = node('article');
    card.className = 'switcher-card';
    card.dataset.accountId = row.id;
    const identity = node('header');
    const email = row.usage?.email || row.email;
    identity.append(node('h3', email || row.id || '—'));
    if (email) identity.title=row.id;
    identity.className = 'switcher-identity';

    const authorizingNow = authorizing(row);
    const reauthorization = latest.logins?.find(item => item.id === row.id && item.reauthorizing);
    const state = stateOf(row);
    const membership = tagOf(row);
    const badges = node('div');
    badges.className = 'switcher-badges';
    const planType = row.usage?.planType;
    const planBadge = node('span', planLabels.get(planType) ?? (planType || '—'));
    planBadge.title = '套餐';
    const tagBadge = node('span', membership.name);
    if(!email)identity.append(node('small','OpenAI'));
    if (membership.id) tagBadge.dataset.tagColor = membership.rule?.color ?? 'blue';
    const healthBadge = node('span', authorizingNow ? (reauthorization ? '重新授权中' : '授权中') : states[state] ?? '—');
    healthBadge.dataset.state = authorizingNow ? 'authorizing' : state;
    for (const badge of [planBadge, tagBadge, healthBadge]) {
      badge.className = 'switcher-badge';
      badges.append(badge);
    }
    planBadge.classList.add('switcher-plan');

    const quotas = node('div');
    quotas.className = 'switcher-quotas';
    quotas.append(...windows.map(([key, label]) => quotaDisplay(label, quota[key])));
    const details = node('dl');
    details.className = 'switcher-detail';
    for (const [label, value, kind] of [
      ['订阅到期', row.usage?.subscription?.expiresAt, 'subscription'],
      ['额度更新', Number.isFinite(row.usageAt) ? new Date(row.usageAt).toISOString() : row.usage?.fetchedAt],
    ]) {
      const valueLine = node('dd');
      valueLine.append(timeOf(value, kind));
      details.append(node('dt', label), valueLine);
    }

    const footer = node('footer');
    const actions = node('div');
    actions.className = 'switcher-buttons';
    const usage = usageStatus(row.id);
    const launch = launcher.state(row.id);
    const desktopLaunch = launcher.desktopState(row.id);
    const waitingForDesktop = desktopLaunch?.phase === 'pending';
    const canRelogin = desktopLaunch?.phase === 'failed' && desktopLaunch.attemptId && desktopLaunch.code === 'desktop_relogin';
    const authorizationBlock = authorizingNow ? '授权完成后可打开 Codex 客户端。' : !row.authorized ? (row.workspaceError || '授权后可打开 Codex 客户端。') : '';
    const cliBlock = !row.enabled ? '启用账号后可打开 Codex CLI。' : !gateway.running ? '启动网关后可打开 Codex CLI。'
      : row.instance !== 'running' ? '启动账号实例后可打开 Codex CLI。' : '';
    for (const [target, client] of launchClients) {
      const desktop = target === 'codex-desktop';
      const relogin = desktop && canRelogin;
      const label = launch?.pending === target ? `正在打开 ${desktop ? '桌面版' : 'CLI'}…`
        : desktop && waitingForDesktop ? '正在准备桌面版…' : relogin ? '重新登录桌面版' : `打开 ${client}`;
      actions.append(rowButton(row, target, label, () => {
        const question=relogin?'重新登录此账号的独立 Codex 桌面版？此操作仅更新此账号的桌面登录。':`使用此账号打开 ${client}？`;
        if(confirm(`${question}\n${email||row.id} · ${row.id}\n请在客户端确认当前登录身份与工作区。`))launcher.launch(row.id,target,relogin);
      }, {
        blocked: busy || Boolean(authorizationBlock || (!desktop && cliBlock)),
        waiting: Boolean(launch?.pending) || (desktop && waitingForDesktop), primary: desktop,
      }));
    }
    actions.append(rowButton(row, 'refresh', usage.pending ? '正在刷新…' : '刷新额度', () => refreshOne(row.id), {
      blocked: busy || !row.authorized || authorizingNow, waiting: usage.pending || usage.bulk,
    }));
    const needsStop = (row.authorized || row.workspaceError) && (row.enabled || row.instance !== 'stopped');
    if (authorizingNow) {
      actions.append(rowButton(row, 'authorize', '查看授权进度', showAuthorization));
    } else if (!needsStop) {
      const label = row.authorized || row.workspaceError ? '重新授权' : '授权账号';
      actions.append(rowButton(row, 'authorize', label, () => authorize(row), { blocked: busy }));
    } else {
      const manageAccount = rowButton(row, 'manage', '管理账号', () => manage(row.id), { blocked: busy });
      manageAccount.setAttribute('aria-describedby', 'switcher-reauthorize-hint');
      actions.append(manageAccount);
    }
    footer.append(actions);
    if (usage.error) {
      const feedback = node('small', (row.usage ? '显示上次额度 · ' : '') + usage.error);
      feedback.dataset.error = 'true';
      feedback.setAttribute('role', 'alert');
      footer.append(feedback);
    }
    for (const [message, failed] of [
      [authorizationBlock || desktopLaunch?.message, !authorizationBlock && desktopLaunch?.phase === 'failed'],
      [!authorizationBlock && (cliBlock || launch?.message), !cliBlock && Boolean(launch?.error)],
    ]) {
      if (!message) continue;
      const feedback = node('small', message);
      feedback.dataset.error = String(Boolean(failed));
      feedback.setAttribute('role', failed ? 'alert' : 'status');
      footer.append(feedback);
    }
    identity.append(healthBadge);
    if(email)badges.append(node('span',row.id));
    card.append(identity, badges, quotas, details, footer);
    return card;
  }

  function updateTimes() {
    const now = Date.now();
    for (const counter of cards.querySelectorAll('[data-countdown]')) {
      const at = timestamp(counter.previousElementSibling.dateTime);
      const value = countdown(counter.dataset.countdown, at, now);
      if (counter.dataset.countdown === 'subscription') counter.dataset.expiry = at <= now ? 'expired' : at - now <= 7 * day ? 'soon' : 'current';
      if (counter.textContent !== value) counter.textContent = value;
    }
  }

  function updateOptions(select, options) {
    const wanted = select.value;
    const previous = [...select.options];
    if (previous.length === options.length && options.every(([value, label], i) => previous[i].value === value && previous[i].text === label)) return;
    select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    if (options.some(([value]) => value === wanted)) select.value = wanted;
  }

  function paint() {
    if (!latest) return;
    const { accounts, tags, gateway, busy } = latest;
    const planTypes = [...new Set(accounts.map(row => row.usage?.planType).filter(Boolean))].sort();
    updateOptions(plan, [['', '全部套餐'], ...planTypes.map(type => [type, planLabels.get(type) ?? type])]);
    updateOptions(tag, [['*', '全部标签'], ['', '未打标签'], ...tags.map(item => [item.id, item.name])]);
    const query = search.value.trim().toLowerCase();
    const ordered = accounts.filter(row => (!plan.value || plan.value === row.usage?.planType)
      && (tag.value === '*' || tag.value === tagOf(row).id)
      && [row.id, row.email, row.usage?.email].some(value => value?.toLowerCase().includes(query)))
      .map(row => ({ row, quota: quotaWindows(row.usage) }));
    if (sort.value) ordered.sort((a, b) => (remaining(b.quota[sort.value]) ?? -1) - (remaining(a.quota[sort.value]) ?? -1));

    const ready=ordered.filter(({row})=>stateOf(row)==='ready').length;
    const low=ordered.filter(({quota})=>windows.some(([key])=>remaining(quota[key])<=20)).length;
    $('switcher-count').textContent=`共 ${ordered.length} 个账号 · ${ready} 可用 · ${low} 个额度偏低`;
    addButton.disabled = busy;
    refreshButton.disabled = busy || !accounts.some(row => row.authorized && row.enabled);
    const pending = usageStatus();
    refreshButton.textContent = pending.bulk ? '正在全部刷新…' : '全部刷新';
    if (pending.bulk || pending.pending) refreshButton.setAttribute('aria-disabled', 'true');
    else refreshButton.removeAttribute('aria-disabled');
    const active = document.activeElement;
    const focused = cards.contains(active) && active.dataset.switcherAction;
    cards.replaceChildren(...ordered.map(({row, quota}) => accountCard(row, quota, busy, gateway)));
    if (focused) cards.querySelector(`[data-switcher-action="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    const empty = $('switcher-empty');
    empty.hidden = Boolean(ordered.length);
    empty.textContent = accounts.length ? '没有符合条件的账号。' : '还没有账号。添加账号后可查看额度和打开 Codex 客户端。';
    updateTimes();
  }

  search.addEventListener('input', paint);
  for (const field of [plan, tag, sort]) field.addEventListener('change', paint);
  addButton.addEventListener('click', add);
  refreshButton.addEventListener('click', () => { if (!refreshButton.hasAttribute('aria-disabled')) refreshAll(); });
  return {
    render: (snapshot, busy) => { latest = { ...snapshot, busy }; paint(); },
    updateTimes,
  };
}
