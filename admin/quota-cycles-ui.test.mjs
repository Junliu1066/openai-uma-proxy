import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createCycleReader, cycleDisplay } from './web/account-switcher.js';

test('切换账号后忽略旧请求，失败后可以重新读取当前账号的空历史', async () => {
  let account = 'a';
  const view = [], pending = [];
  const reader = createCycleReader({ account: () => account, loading() {},
    fetchCycles(id) { const req = Promise.withResolvers(); pending.push({ id, ...req }); return req.promise; },
    show: cycles => view.push(cycles), failed: () => view.push('error') });
  const first = reader.load();
  reader.reset(); account = 'b';
  const second = reader.load(); pending[1].reject(new Error()); await second;
  const retry = reader.load(); pending[2].resolve({ cycles: [] }); await retry;
  pending[0].resolve({ cycles: ['a'] }); await first;
  account = null; await reader.load();
  assert.deepEqual(pending.map(request => request.id), ['a', 'b', 'b']);
  assert.deepEqual(view, ['error', []]);
});

const base = { kind: 'primary', windowSeconds: 18000, resetAt: '2026-12-08T12:00:00Z',
  firstUsedPercent: 0, lastUsedPercent: 18, observedTokens: 22500, tokensPerPoint: 1250, changePercent: -12.5, samples: 3 };
const weekly = { ...base, kind: 'secondary', windowSeconds: 604800, tokensPerPoint: null, changePercent: null };
test('已用零值、缺失估算与有符号变化分别保留，周窗口不按位置猜测', () => {
  assert.deepEqual(cycleDisplay(base).rows.map(([, value]) => value), ['0% → 18%', '1,250', '-12.5%']);
  assert.deepEqual(cycleDisplay(weekly).rows.map(([, value]) => value), ['0% → 18%', '—', '暂无可比数据']);
  assert.match(cycleDisplay({ ...weekly, kind: 'primary' }).window, /每周窗口 · 主窗口/);
  assert.equal(cycleDisplay({ ...base, changePercent: 2.5 }).rows[2][1], '+2.5%');
});

test('账号历史在桌面和窄屏按需读取，失败后可重试，迟到结果不会串号', async t => {
  let chromium;
  try { ({ chromium } = createRequire(import.meta.url)('playwright')); }
  catch { return t.skip('Playwright 未安装'); }
  let browser;
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }); }
  catch (error) {
    if (/spawn EPERM|not found|doesn.t exist/i.test(error.message)) return t.skip('此环境不能启动 Chrome');
    throw error;
  }
  t.after(() => browser.close());
  const accounts = ['fixture-a', 'fixture-b'].map(id => ({ id, enabled: false, authorized: false, instance: 'stopped' }));
  for (const width of [1440, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(5000);
    const reads = [], unexpected = [];
    const late = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    // No network or account files: intercept every browser request, including the document.
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://quota.invalid') return route.abort();
      const file = url.pathname.slice(1) || 'index.html';
      if (/^(index\.html|[a-z-]+\.(js|css))$/.test(file)) {
        return route.fulfill({ body: await readFile(new URL('./web/' + file, import.meta.url)), contentType: file.endsWith('js') ? 'text/javascript' : file.endsWith('css') ? 'text/css' : 'text/html' });
      }
      if (file === 'api/session') return route.fulfill({ json: { csrf: 'fixture' } });
      if (file === 'api/state') return route.fulfill({ json: { accounts, groups: [], tags: [], keys: [], logins: [], gateway: { port: 12000, running: false } } });
      if (file === 'api/quota-cycles') {
        const account = url.searchParams.get('account');
        reads.push([route.request().method(), account]);
        if (reads.length === 1) return route.fulfill({ status: 503, json: {} });
        if (reads.length === 3) { await late.promise; await route.fulfill({ json: { cycles: [base] } }); delivered.resolve(); return; }
        return route.fulfill({ json: { cycles: account === 'fixture-b' ? [] : [base, weekly] } });
      }
      unexpected.push(file);
      return route.fulfill({ status: 404, json: {} });
    });
    await page.goto('http://quota.invalid/#account-page');
    const open = id => page.getByRole('button', { name: '接入配置：' + id, exact: true }).click();
    await open('fixture-a');
    const summary = page.locator('#quota-history summary');
    assert.deepEqual(reads, []);
    await summary.focus(); await summary.press('Enter');
    await page.getByRole('button', { name: '重试读取历史' }).click();
    await page.getByText('-12.5%', { exact: true }).waitFor();
    assert.equal(await page.locator('#quota-history-list section').count(), 2);
    await page.getByText('暂无可比数据', { exact: true }).waitFor();
    assert.match(await page.locator('#quota-history').innerText(), /模型、缓存命中和网关外用量/);
    assert.ok(await page.locator('#connection').evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.QUOTA_UI_SCREENSHOTS) {
      await page.locator('#quota-history').screenshot({ path: `${process.env.QUOTA_UI_SCREENSHOTS}/quota-${width}.png` });
    }
    await summary.click(); await summary.click();
    await page.getByText('正在读取额度历史…').waitFor();
    await page.locator('#close-config').click(); await open('fixture-b');
    await summary.click(); await page.getByText('此账号尚无额度周期记录。').waitFor();
    late.resolve(); await delivered.promise;
    await page.waitForLoadState('networkidle');
    assert.equal(await page.locator('#quota-history-list').innerText(), '');
    assert.deepEqual(reads, ['fixture-a', 'fixture-a', 'fixture-a', 'fixture-b'].map(id => ['GET', id]));
    assert.deepEqual(unexpected, []);
    await page.close();
  }
});
