import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAdminServer } from './server.mjs';
import { createLaunchController } from './web/launch.js';
import { quotaWindows } from './web/account-switcher.js';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

// Only the shipped static UI is served. No account files, network proxy or native launcher.
async function fixture({ cold = false, holdLogin } = {}) {
  const actions = [];
  const quotaReads = [];
  const desktopLaunches = new Map();
  let desktopAttempt = 0;
  let logins = [];
  const resetAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const expiresAt = new Date(Date.now() + 20 * 86400000).toISOString();
  const weekly = { windowSeconds: 604800, usedPercent: 25, resetAt };
  const accounts = ['sample-one', 'sample-two', 'not-authorized', 'stopped-account'].map((id, i) => ({
    id, email: `${id}@example.invalid`, enabled: i < 2 || (!cold && i === 2), authorized: i !== 2,
    usageScope: 'fixture-' + id, instance: i >= 2 ? 'stopped' : 'running', state: 'ready',
  }));
  accounts[0].usage = { primary: { windowSeconds: 18000, usedPercent: 15, resetAt }, secondary: { ...weekly, usedPercent: 65 },
    planType: 'plus', fetchedAt: new Date().toISOString(), subscription: { expiresAt, active: true } };
  accounts[1].usage = { primary: weekly, planType: 'free' };
  const quotas = new Map(accounts.flatMap(row => row.usage ? [[row.id, row.usage]] : []));
  if (cold) for (const row of accounts) row.usage = null;
  const tags = [{ id: 'focus', name: '常用', members: ['sample-two'], rule: { color: 'purple' } }];
  const files = new Set(['index.html', 'style.css', 'app.js', 'refresh-channel.js', 'credentials.js', 'launch.js', 'dashboard.js', 'dashboard.css', 'account-switcher.js', 'account-switcher.css']);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const file = url.pathname.slice(1) || 'index.html';
    if (files.has(file)) {
      res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
      return res.end(await readFile(new URL('./web/' + file, import.meta.url)));
    }
    res.setHeader('Content-Type', 'application/json');
    const json = (status, value) => { res.statusCode = status; res.end(JSON.stringify(value)); };
    if (url.pathname === '/api/session') return json(200, { csrf: 'fixture' });
    if (url.pathname === '/api/state') return json(200, { accounts, groups: [], tags, keys: [], logins, desktopLaunches: [...desktopLaunches.values()], gateway: { running: true, port: 18316 } });
    if (url.pathname === '/api/action' && req.method === 'POST') {
      let body = ''; for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      if (payload.action === 'usage') {
        const [id] = payload.ids;
        quotaReads.push(id);
        await new Promise(resolve => setTimeout(resolve, 300));
        const account = accounts.find(row => row.id === id);
        if (!quotas.has(id)) return json(200, { details: { results: [{ id, error: '本次额度读取失败。' }] } });
        account.usage = quotas.get(id);
        account.usageAt = Date.now();
        account.usageVersion = `fixture-${quotaReads.length}-${id}`;
        return json(200, { details: { results: [{ id, usage: account.usage, usageAt:account.usageAt,
          usageScope:account.usageScope, usageVersion:account.usageVersion }] } });
      }
      actions.push(payload);
      const delayed = holdLogin?.(payload);
      if (delayed) {
        const error = await delayed;
        return error ? json(409, { error: { message: error } }) : json(200, { details: { submitted: true } });
      }
      await new Promise(resolve => setTimeout(resolve, 300));
      if (payload.action === 'reauthorize') {
        logins = [{ id: payload.ids[0], reauthorizing: true, attemptId: 'fixture-attempt', phase: 'running',
          url: 'https://example.invalid/authorize?state=fixture' }];
        return json(200, { details: { logins } });
      }
      if (payload.action === 'cancel-reauthorize') {
        if (payload.attemptId !== logins[0]?.attemptId) return json(409, { error: { message: '授权已变更。' } });
        logins = [{ ...logins[0], phase: 'failed', message: '已取消重新授权，已保留原授权和账号记录。' }];
        return json(200, { details: { logins } });
      }
      if (payload.action === 'codex-desktop') {
        const [id] = payload.ids;
        if (id === 'sample-one') return json(409, { error: { code: 'isolation_unverified' } });
        const details = { id, target: 'desktop', attemptId: `desktop-${++desktopAttempt}`, phase: 'pending', message: '请在独立 Chrome 中完成桌面登录。' };
        desktopLaunches.set(id, details);
        return json(200, { ok: true, details });
      }
      if (payload.action !== 'codex-cli') return json(404, {});
      const mine = actions.filter(item => item.action === 'codex-cli' && item.ids[0] === 'sample-one').length;
      if (payload.ids[0] === 'sample-one' && mine % 2) return json(409, { error: { code: 'client_not_found', message: 'private-test-marker' } });
      return json(200, { ok: true });
    }
    json(404, {});
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/#account-switcher`, actions, quotaReads,
    setLogins: value => { logins = value; },
    desktopState(id, state) { desktopLaunches.set(id, { ...desktopLaunches.get(id), ...state }); },
    authorize(id) {
      accounts.find(row => row.id === id).authorized = true;
      quotas.set(id, { primary: { ...weekly, usedPercent: 55 }, planType: 'free' });
    },
  };
}

if (process.argv.includes('--preview')) {
  console.log((await fixture()).url);
} else {
  test('管理服务提供启动模块和账号切换器资源', async t => {
    const root = await mkdtemp(join(tmpdir(), 'launch-ui-'));
    const app = createAdminServer({ root, service: { finishLogins() {}, close() {} } });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
    for (const [name, type] of [['refresh-channel.js', 'text/javascript'], ['launch.js', 'text/javascript'], ['account-switcher.js', 'text/javascript'], ['account-switcher.css', 'text/css']]) {
      const res = await fetch(new URL(name, app.entryUrl));
      assert.equal(res.status, 200);
      assert.ok(res.headers.get('content-type').startsWith(type));
      assert.equal(await res.text(), await readFile(new URL('./web/' + name, import.meta.url), 'utf8'));
    }
  });
  test('明确的窗口时长优先，未知时长兼容原有位置，无关窗口不计入 5 小时', () => {
    const weekly = { windowSeconds: 604800 }, hourly = { windowSeconds: 18000 }, other = { windowSeconds: 3600 };
    const legacyPrimary = { usedPercent: 40 }, legacySecondary = { usedPercent: 45, windowSeconds: null };
    assert.deepEqual(quotaWindows({ primary: weekly, secondary: hourly }), { fiveHour: hourly, week: weekly });
    assert.deepEqual(quotaWindows({ primary: weekly, secondary: other }), { fiveHour: undefined, week: weekly });
    assert.deepEqual(quotaWindows({ primary: legacyPrimary, secondary: legacySecondary }), { fiveHour: legacyPrimary, week: legacySecondary });
  });
  test('逐行锁只发一次，错误脱敏，结果未知不重发', async () => {
    const requests = [], replies = [];
    const controller = createLaunchController((path, body, signal) => {
      assert.equal(path, '/api/action'); assert.ok(signal instanceof AbortSignal);
      requests.push(body); return new Promise((resolve, reject) => replies.push({ resolve, reject }));
    }, () => {});
    const pending = controller.launch('one', 'codex-desktop');
    assert.deepEqual(controller.state('one'), { pending: 'codex-desktop' });
    await controller.launch('one', 'codex-cli');
    const other = controller.launch('two', 'codex-cli');
    const desktop = { id: 'one', target: 'desktop', attemptId: 'launch-1', phase: 'pending', message: '正在准备。' };
    replies[0].resolve({ ok: true, details: desktop }); replies[1].reject(Object.assign(Error('private'), { code: 'egress_not_bound' }));
    await Promise.all([pending, other]);
    assert.deepEqual(controller.desktopState('one'), desktop);
    await controller.launch('one', 'codex-desktop');
    assert.equal(requests.length, 2);
    assert.deepEqual(controller.state('two'), { error: true, message: '无法确认固定出口，请检查此账号的代理绑定后重试。' });
    const retry = controller.launch('two', 'codex-cli'); replies[2].reject(Error('private')); await retry;
    assert.match(controller.state('two').message, /先查看本机/);
    assert.deepEqual(requests, [{ action: 'codex-desktop', ids: ['one'] }, { action: 'codex-cli', ids: ['two'] }, { action: 'codex-cli', ids: ['two'] }]);
    const unavailable = controller.launch('two', 'codex-desktop');
    replies[3].reject(Object.assign(Error('private'), { code: 'isolation_unverified' }));
    await unavailable;
    assert.equal(controller.desktopState('two').message, '无法验证此账号的桌面隔离，未打开桌面版。可使用此卡片的 Codex CLI。');
    const failed = { ...desktop, phase: 'failed', code: 'desktop_relogin', message: '独立桌面授权已失效。' };
    controller.syncDesktop([failed], [{ id: 'one' }, { id: 'two' }]);
    await controller.launch('two', 'codex-desktop', true);
    assert.equal(requests.length, 4);
    const relogin = controller.launch('one', 'codex-desktop', true);
    assert.deepEqual(requests.at(-1), { action: 'codex-desktop', ids: ['one'], forceLogin: true });
    const terminal = { ...desktop, attemptId: 'launch-2', phase: 'requested', message: '已发送桌面启动请求。' };
    controller.syncDesktop([terminal], [{ id: 'one' }, { id: 'two' }]);
    replies[4].resolve({ ok: true, details: { ...terminal, phase: 'pending' } });
    await relogin;
    assert.deepEqual(controller.desktopState('one'), terminal);
  });
  test('账号切换器在不同桌面窗口宽度只启动指定账号，区分受理、错误并可重试', async t => {
    let chromium;
    try { ({ chromium } = createRequire(import.meta.url)('playwright')); }
    catch { return t.skip('未安装可选浏览器测试工具 Playwright'); }
    let browser;
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }); }
    catch (error) {
      if (/spawn EPERM|not found|doesn.t exist/i.test(error.message)) return t.skip('本环境无法启动 Chrome；请用工作台浏览器打开 --preview');
      throw error;
    }
    t.after(() => browser.close());
    const { server, url, actions, quotaReads, desktopState } = await fixture();
    t.after(() => server.close());
    for (const [width, columns] of [[1440, 3], [1024, 2]]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.addInitScript(() => {
        const schedule = window.setInterval.bind(window);
        window.setInterval = (callback, delay, ...args) => {
          if (delay === 10000) { window.fixtureTick = callback; return 0; }
          return schedule(callback, delay, ...args);
        };
      });
      await page.goto(url);
      const button = (label, id = 'sample-one') => page.getByRole('button', {
        name: label === '打开 Codex 桌面版' ? `打开桌面版：${id} · Codex 桌面版` : `${label}：${id}`, exact: true,
      });
      const confirmLaunch = () => page.once('dialog', dialog => dialog.accept());
      const grid = page.locator('#switcher-cards');
      const card = id => grid.locator(`[data-account-id="${id}"]`);
      await page.getByRole('heading', { name: '账号切换器', exact: true }).waitFor();
      await page.getByText('已刷新 2 个账号。').waitFor();
      assert.equal(await page.locator('#switcher-nav').getAttribute('aria-current'), 'page');
      assert.equal(await grid.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), columns);
      await card('sample-one').evaluate(el => {
        // The dashboard now renders metrics lazily. Compare with a permanent management panel.
        const style = getComputedStyle(el), otherCard = getComputedStyle(document.querySelector('.group-layout > .panel'));
        const primary = getComputedStyle(document.getElementById('switcher-add'));
        const onboard = getComputedStyle(document.getElementById('onboard'));
        if (style.colorScheme !== 'dark' || style.backgroundColor !== otherCard.backgroundColor || style.borderColor !== otherCard.borderColor
          || primary.backgroundColor !== onboard.backgroundColor) throw new Error('账号切换器应与桌面管理台共享深色主题。');
      });
      assert.equal(await card('sample-two').getByRole('progressbar', { name: '每周剩余额度' }).getAttribute('value'), '75');
      assert.equal(await card('sample-two').getByRole('progressbar', { name: '5 小时剩余额度' }).count(), 0);
      await card('sample-one').getByText(/剩余 \d+ 天/).waitFor();
      assert.equal(await button('打开 Codex CLI', 'not-authorized').isDisabled(), true);
      assert.equal(await button('打开 Codex 桌面版', 'not-authorized').isDisabled(), true);
      assert.equal(await button('打开 Codex CLI', 'stopped-account').isDisabled(), true);
      assert.equal(await button('打开 Codex 桌面版', 'stopped-account').isEnabled(), true);
      assert.match(await button('打开 Codex 桌面版').getAttribute('class'), /\bprimary\b/);
      await page.locator('#switcher-sort').selectOption('week');
      assert.equal(await grid.locator('article').first().getAttribute('data-account-id'), 'sample-two');
      await page.locator('#switcher-tag').selectOption('focus');
      assert.equal(await grid.locator('article').count(), 1);
      await page.locator('#switcher-tag').selectOption('*');
      await page.locator('#switcher-plan').selectOption('plus');
      assert.equal(await grid.locator('article').first().getAttribute('data-account-id'), 'sample-one');
      await page.locator('#switcher-plan').selectOption('');
      await page.locator('#switcher-search').fill('no-match');
      await page.getByText('没有符合条件的账号。').waitFor();
      await page.locator('#switcher-search').fill('sample');
      const desktop = button('打开 Codex 桌面版'), cli = button('打开 Codex CLI');
      const start = actions.length;
      confirmLaunch();
      await desktop.focus(); await desktop.press('Enter');
      const pendingDesktop = button('正在打开 桌面版…');
      assert.equal(await pendingDesktop.getAttribute('aria-disabled'), 'true');
      assert.equal(await cli.getAttribute('aria-disabled'), 'true');
      await pendingDesktop.dispatchEvent('click');
      await cli.dispatchEvent('click');
      await card('sample-one').getByRole('alert').filter({ hasText: '无法验证此账号的桌面隔离，未打开桌面版。' }).waitFor();
      assert.equal(await desktop.evaluate(el => el === document.activeElement), true);
      confirmLaunch();
      await button('打开 Codex 桌面版', 'sample-two').click();
      await card('sample-two').getByText('请在独立 Chrome 中完成桌面登录。').waitFor();
      const preparing = button('正在准备桌面版…', 'sample-two');
      assert.equal(await preparing.getAttribute('aria-disabled'), 'true');
      assert.equal(await button('打开 Codex CLI', 'sample-two').getAttribute('aria-disabled'), null);
      await preparing.dispatchEvent('click');
      desktopState('sample-two', { phase: 'requested', message: '已发送桌面启动请求，请在客户端确认登录账号。' });
      await page.evaluate(() => window.fixtureTick());
      await card('sample-two').getByText('已发送桌面启动请求，请在客户端确认登录账号。').waitFor();
      confirmLaunch();
      await cli.focus(); await cli.press('Enter');
      const pending = button('正在打开 CLI…');
      assert.equal(await pending.getAttribute('aria-disabled'), 'true');
      await pending.dispatchEvent('click');
      await card('sample-one').getByRole('alert').filter({ hasText: '未找到客户端，请先在本机安装后重试。' }).waitFor();
      assert.equal(await cli.evaluate(el => el === document.activeElement), true);
      assert.equal(await page.getByText('private-test-marker').count(), 0);
      confirmLaunch();
      await cli.click();
      await card('sample-one').getByText('已向本机发送 Codex CLI 启动请求。').waitFor();
      confirmLaunch();
      await button('打开 Codex CLI', 'sample-two').click();
      await card('sample-two').getByText('已向本机发送 Codex CLI 启动请求。').waitFor();
      assert.deepEqual(actions.slice(start), [
        { action: 'codex-desktop', ids: ['sample-one'] }, { action: 'codex-desktop', ids: ['sample-two'] },
        ...['sample-one', 'sample-one', 'sample-two'].map(id => ({ action: 'codex-cli', ids: [id] })),
      ]);
      desktopState('sample-two', { phase: 'failed', code: 'desktop_relogin', message: '独立桌面授权已失效。' });
      await page.evaluate(() => window.fixtureTick());
      const relogin = button('重新登录桌面版', 'sample-two');
      const actionCount = actions.length;
      page.once('dialog', dialog => dialog.dismiss());
      await relogin.click();
      assert.equal(actions.length, actionCount);
      page.once('dialog', dialog => dialog.accept());
      await relogin.click();
      await card('sample-two').getByText('请在独立 Chrome 中完成桌面登录。').waitFor();
      assert.deepEqual(actions.at(-1), { action: 'codex-desktop', ids: ['sample-two'], forceLogin: true });
      desktopState('sample-two', { phase: 'requested', message: '已发送桌面启动请求，请在客户端确认登录账号。' });
      await page.evaluate(() => window.fixtureTick());
      assert.equal(await page.locator('#switcher-search').inputValue(), 'sample');
      const quotaStart = quotaReads.length;
      await page.locator('#switcher-search').fill('');
      await button('刷新额度', 'stopped-account').click();
      await button('正在刷新…', 'stopped-account').dispatchEvent('click');
      await card('stopped-account').getByRole('alert').filter({ hasText: '本次额度读取失败。' }).waitFor();
      assert.deepEqual(quotaReads.slice(quotaStart), ['stopped-account']);
      await page.getByRole('button', { name: '全部刷新', exact: true }).click();
      await page.getByText('已刷新 2 个账号。').waitFor();
      assert.deepEqual(quotaReads.slice(quotaStart), ['stopped-account', 'sample-one', 'sample-two']);
      assert.equal(await button('重新授权').count(), 0);
      assert.equal(await button('管理账号').count(), 1);
      await button('重新授权', 'stopped-account').click();
      const authorization = page.locator('#switcher-login #login-result');
      await authorization.getByRole('button', { name: '用专属 Chrome 打开', exact: true }).waitFor();
      await authorization.getByText(/取消或失败时会保留原授权和账号记录/).waitFor();
      await authorization.getByRole('button', { name: '取消重新授权' }).click();
      await authorization.getByText(/已取消重新授权，已保留原授权和账号记录/).waitFor();
      assert.equal(await authorization.getByRole('button', { name: '用专属 Chrome 打开', exact: true }).count(), 0);
      assert.deepEqual(actions.slice(-2), [
        { action: 'reauthorize', ids: ['stopped-account'], browser: 'default' },
        { action: 'cancel-reauthorize', ids: ['stopped-account'], attemptId: 'fixture-attempt' },
      ]);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (!await page.locator('#accounts-nav').isVisible()) await page.locator('#menu').click();
      await page.locator('#accounts-nav').click();
      const checkbox = page.getByRole('checkbox', { name: '选择 sample-two', exact: true });
      await page.getByText(/检查 · 每 5 分钟刷新/).waitFor();
      await page.locator('#filter').fill('sample');
      await checkbox.check();
      assert.equal(await checkbox.isChecked(), true);
      assert.equal(await page.getByRole('button', { name: /打开 Codex/ }).count(), 0);
      const weeklyRow = page.getByRole('row').filter({ hasText: 'sample-two@example.invalid' });
      assert.equal(await weeklyRow.getByRole('progressbar', { name: '5 小时剩余' }).count(), 0);
      assert.equal(await weeklyRow.getByRole('progressbar', { name: '每周剩余' }).getAttribute('value'), '75');
      await button('接入配置', 'sample-two').click();
      assert.equal(await page.locator('#fiveHour-percent').textContent(), '—');
      assert.equal(await page.locator('#week-percent').textContent(), '已用 25%');
      await page.locator('#close-config').click();
      if (width === 1024) {
        const box = page.getByRole('region', { name: '账号列表' });
        // Compact tablet layout keeps all seven columns visible without scrolling.
        assert.equal(await box.getByRole('columnheader').count(), 7);
        assert.ok(await box.evaluate(el => el.clientWidth > 0 && el.scrollWidth === el.clientWidth));
      }
      if (!await page.locator('#dashboard-nav').isVisible()) await page.locator('#menu').click();
      await page.locator('#dashboard-nav').click();
      await page.getByRole('button', { name: /sample-two@example\.invalid.*5 小时 —，每周 75%/ }).waitFor();
      await page.close();
    }

    await t.test('空缓存首次刷新，共享五分钟周期，授权成功只补读一次', async () => {
      const source = await fixture({ cold: true });
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          const schedule = window.setInterval.bind(window), now = Date.now.bind(Date);
          window.fixtureOffset = 0;
          Date.now = () => now() + window.fixtureOffset;
          Object.defineProperty(document, 'hidden', { get: () => Boolean(window.fixtureHidden) });
          window.setInterval = (callback, period, ...args) => {
            if (period === 10000) { window.fixtureTick = callback; return 0; }
            return schedule(callback, period, ...args);
          };
        });
        source.setLogins([{ id: 'stopped-account', phase: 'done', attemptId: 'history', reauthorizing: true }]);
        await page.goto(source.url);
        await page.getByText('已刷新 2 个账号。').waitFor();
        assert.deepEqual(source.quotaReads, ['sample-one', 'sample-two']);
        if (!await page.locator('#accounts-nav').isVisible()) await page.locator('#menu').click();
        await page.locator('#accounts-nav').click();
        await page.getByRole('heading', { name: '账号管理', exact: true }).waitFor();
        await page.evaluate(() => window.fixtureTick());
        assert.deepEqual(source.quotaReads, ['sample-one', 'sample-two']);
        if (!await page.locator('#switcher-nav').isVisible()) await page.locator('#menu').click();
        await page.locator('#switcher-nav').click();

        source.setLogins([{ id: 'not-authorized', phase: 'running', url: 'https://example.invalid/authorize?state=new' }]);
        await page.evaluate(() => window.fixtureTick());
        await page.locator('#login-private').waitFor();
        source.authorize('not-authorized');
        source.setLogins([{ id: 'not-authorized', phase: 'done', url: null }]);
        await page.evaluate(() => window.fixtureTick());
        const card = page.locator('[data-account-id="not-authorized"]');
        await card.getByText('45%').waitFor();
        await page.evaluate(() => window.fixtureTick());
        assert.deepEqual(source.quotaReads, ['sample-one', 'sample-two', 'not-authorized']);

        await page.evaluate(() => { window.fixtureOffset = 300000; window.fixtureHidden = true; return window.fixtureTick(); });
        assert.deepEqual(source.quotaReads, ['sample-one', 'sample-two', 'not-authorized']);
        await page.evaluate(() => { window.fixtureHidden = false; document.dispatchEvent(new Event('visibilitychange')); });
        await page.getByText('已刷新 2 个账号。').waitFor();
        assert.deepEqual(source.quotaReads, ['sample-one', 'sample-two', 'not-authorized', 'sample-one', 'sample-two']);
      } finally { await page.close(); await new Promise(resolve => source.server.close(resolve)); }
    });

    await t.test('切换授权后，旧浏览器请求、回调和取消的反馈不进入新面板', async () => {
      const delayed = new Map();
      const source = await fixture({ holdLogin: payload => delayed.get(payload.action)?.promise });
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          const schedule = window.setInterval.bind(window);
          window.setInterval = (callback, period, ...args) => {
            if (period === 10000) { window.fixtureTick = callback; return 0; }
            return schedule(callback, period, ...args);
          };
        });
        await page.goto(source.url);
        await page.getByText('已刷新 2 个账号。').waitFor();
        const pending = (attempt, state) => ({ id: 'stopped-account', phase: 'running', attemptId: attempt, reauthorizing: true,
          url: `https://example.invalid/authorize?state=${state}` });
        const panel = page.locator('#switcher-login');
        for (const name of ['login-private', 'login-callback', 'login-cancel']) {
          const action = name === 'login-cancel' ? 'cancel-reauthorize' : name;
          const reply = Promise.withResolvers();
          delayed.set(action, reply);
          source.setLogins([pending(`${name}-old`, 'old')]);
          await page.evaluate(() => window.fixtureTick());
          await panel.getByRole('button', { name: '用专属 Chrome 打开', exact: true }).waitFor();
          if (name === 'login-callback') {
            await panel.locator('summary').click();
            await panel.locator('#login-callback-url').fill('http://localhost:1455/auth/callback?state=old');
          }
          const sent = page.waitForRequest(request => request.url().endsWith('/api/action') && request.postDataJSON()?.action === action);
          await panel.locator('#' + name).click();
          if (sent) await sent;
          source.setLogins([pending(`${name}-new`, 'new')]);
          await page.evaluate(() => window.fixtureTick());
          assert.equal(await panel.locator('#login-private').isEnabled(),true);
          await panel.locator('summary').click();
          await panel.locator('#login-callback-url').fill('http://localhost:1455/auth/callback?state=new');
          {
            const response = page.waitForResponse(item => item.url().endsWith('/api/action') && item.request().postDataJSON()?.action === action);
            reply.resolve(name === 'login-callback' ? null : '旧授权操作失败');
            await (await response).finished();
          }
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await panel.locator('#login-feedback').textContent(), '');
          assert.match(await panel.locator('#login-callback-url').inputValue(), /state=new$/);
        }
      } finally {
        for (const reply of delayed.values()) reply.resolve('结束测试');
        await page.close();
        await new Promise(resolve => source.server.close(resolve));
      }
    });
  });
}
