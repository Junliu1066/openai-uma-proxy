import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { requireWorkspace, samePlan, mismatch } from '../pool/workspace-identity.mjs';
import { rawQuotaPercent } from '../pool/quota-cycles.mjs';
import { proxyFor, readAccounts } from '../pool/accounts.mjs';

// Read-only view of the account's own ChatGPT subscription and rate-limit windows.
// The access token is passed through a curl config on stdin so it never appears in argv.
const host = 'https://chatgpt.com';
const paths = { usage: '/backend-api/wham/usage', subscription: '/backend-api/subscriptions' };
const limitBytes = 64 * 1024;
// A literal marker avoids backslash escapes inside a curl config well-formedness trap.
const statusMarker = '__uma_status__';

function percent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

function windowOf(source) {
  if (!source || typeof source !== 'object') return null;
  const resetAt = Number.isFinite(source.reset_at) ? new Date(source.reset_at * 1000) : null;
  return {
    [rawQuotaPercent]: source.used_percent,
    usedPercent: percent(source.used_percent),
    windowSeconds: Number.isFinite(source.limit_window_seconds) ? source.limit_window_seconds : null,
    resetAt: resetAt && !Number.isNaN(resetAt.valueOf()) ? resetAt.toISOString() : null,
  };
}

export function normalizeUsage(usage, subscription) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const rate = usage.rate_limit && typeof usage.rate_limit === 'object' ? usage.rate_limit : {};
  // An error envelope or empty body must never replace a previously good snapshot.
  const usable = Boolean(rate.limit_reached === true || rate.primary_window || rate.secondary_window || usage.email || usage.plan_type);
  if (!usable) return null;
  const entitlement = subscription?.entitlement;
  const credits = usage.credits && typeof usage.credits === 'object' ? usage.credits : {};
  return {
    email: typeof usage.email === 'string' ? usage.email : null,
    planType: typeof usage.plan_type === 'string' ? usage.plan_type : null,
    limitReached: rate.limit_reached === true,
    primary: windowOf(rate.primary_window),
    secondary: windowOf(rate.secondary_window),
    credits: {
      hasCredits: credits.has_credits === true,
      unlimited: credits.unlimited === true,
    },
    subscription: entitlement && typeof entitlement === 'object' ? {
      active: entitlement.has_active_subscription === true,
      plan: typeof entitlement.subscription_plan === 'string' ? entitlement.subscription_plan : null,
      expiresAt: typeof entitlement.expires_at === 'string' ? entitlement.expires_at : null,
      cancelsAt: typeof entitlement.cancels_at === 'string' ? entitlement.cancels_at : null,
    } : null,
    fetchedAt: new Date().toISOString(),
  };
}

export function readCredential(root, id) {
  const directory = join(root, 'accounts', id, 'auth');
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info?.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new Error('凭证目录不安全或不存在');
  }
  const names = readdirSync(directory).filter(name => name.endsWith('.json'));
  if (names.length !== 1) throw new Error('凭证数量异常');
  const path = join(directory, names[0]);
  if (names[0].includes('/') || names[0] === '.' || names[0] === '..') throw new Error('凭证文件名不安全');
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ELOOP') throw new Error('凭证文件不安全');
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.size > limitBytes) {
      throw new Error('凭证文件不安全');
    }
    const credential = JSON.parse(readFileSync(fd, 'utf8'));
    if (typeof credential.access_token !== 'string' || !credential.access_token) throw new Error('凭证缺少访问令牌');
    return {
      email: typeof credential.email === 'string' ? credential.email : null,
      plan: requireWorkspace(credential, join(root, 'accounts', id)).plan,
      token: credential.access_token,
      accountId: typeof credential.account_id === 'string' ? credential.account_id : '',
    };
  } finally { closeSync(fd); }
}

export function systemProxy(run = spawn) {
  return new Promise(resolve => {
    const child = run('/usr/sbin/scutil', ['--proxy'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout?.setEncoding?.('utf8');
    if (typeof child.stdout?.on === 'function') child.stdout.on('data', chunk => { output += chunk; });
    child.once('error', () => resolve(null));
    child.once('exit', () => {
      const enabled = /HTTPSEnable\s*:\s*1/.test(output);
      const name = /HTTPSProxy\s*:\s*(\S+)/.exec(output)?.[1];
      const port = /HTTPSPort\s*:\s*(\d+)/.exec(output)?.[1];
      resolve(enabled && name && port ? `http://${name}:${port}` : null);
    });
  });
}

function config(lines) {
  return lines.map(([key, value]) => value === undefined
    ? key
    : `${key} = "${String(value).replace(/["\\]/g, character => `\\${character}`)}"`).join('\n') + '\n';
}

export function requestJson(path, { token, accountId, proxy, targetUrl = host, timeout = 12000 }, run = spawn) {
  const url = new URL(path, targetUrl);
  const lines = [
    ['url', url.href], ['silent'], ['show-error'], ['max-time', Math.ceil(timeout / 1000)],
    ['header', 'accept: application/json'], ['header', `authorization: Bearer ${token}`],
    ...(accountId ? [['header', `chatgpt-account-id: ${accountId}`]] : []),
    ...(proxy ? [['proxy', proxy], ['noproxy', '']] : []),
    ['write-out', `${statusMarker}%{http_code}|%{http_connect}|%{time_connect}|%{time_appconnect}|%{time_starttransfer}|%{time_total}`],
  ];
  return new Promise((resolve, reject) => {
    const child = run('/usr/bin/curl', ['-q', '--config', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let body = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { body += chunk; if (body.length > limitBytes * 4) child.kill(); });
    child.stderr.on('data', () => {}); // Drain without retaining upstream text.
    child.once('error', reject);
    child.once('close', code => {
      const split = body.lastIndexOf(statusMarker);
      const fields = split < 0 ? [] : body.slice(split + statusMarker.length).trim().split('|');
      const status = Number(fields[0]);
      const tunnel = Number(fields[1]);
      const timings = {};
      for (const [i, name] of ['connectMs', 'tlsMs', 'firstByteMs', 'totalMs'].entries()) {
        const raw = fields[i + 2];
        if (/^\d{1,8}(?:\.\d{1,9})?$/.test(raw)) timings[name] = Math.round(Number(raw) * 1000);
      }
      if (code !== 0) {
        return reject(Object.assign(new Error('未能连接上游'), { code: 'network', exitCode: code,
          status: status >= 100 && status <= 599 ? status : undefined,
          tunnel: tunnel >= 100 && tunnel <= 599 ? tunnel : undefined, timings }));
      }
      if (!Number.isInteger(status) || status < 100) {
        // No HTTP status means the tunnel failed before any response headers arrived.
        return reject(Object.assign(new Error('未能连接上游'), { code: 'network' }));
      }
      if (status === 401 || status === 403) {
        return reject(Object.assign(new Error('登录状态已失效'), { code: 'auth', status }));
      }
      if (status < 200 || status >= 300) return reject(Object.assign(new Error(`上游 HTTP ${status}`), { status }));
      try { resolve(JSON.parse(body.slice(0, split))); }
      catch { reject(Object.assign(new Error('上游返回了无法解析的内容'), { code: 'parse' })); }
    });
    child.stdin.end(config(lines));
  });
}

export function proxyHandshakeFailed(error) {
  return error.code === 'network' && error.exitCode === 35 && error.tunnel === 200 &&
    error.status === undefined && error.timings?.tlsMs === 0 && error.timings?.firstByteMs === 0;
}

export const quotaBindingRequired = '账号尚未绑定独立出口，无法读取额度。';

export async function fetchQuota(root, id, { usageOnly = false, run = spawn, log = message => console.warn(message) } = {}) {
  const account = readAccounts(root).find(row => row.id === id);
  if (!account) throw new Error('账号未登记。');
  if (!account.environment) throw new Error(quotaBindingRequired);
  if (!account.enabled && usageOnly) throw new Error('停用账号仅支持通过已绑定出口手动读取额度。');
  const { token, accountId, plan } = readCredential(root, id);
  const options = { token, accountId, proxy: proxyFor(account.environment) };
  const subscriptionPath = `${paths.subscription}?account_id=${encodeURIComponent(accountId)}`;
  async function readUsage() {
    for (let attempt = 1; ; attempt++) {
      try { return await requestJson(paths.usage, options, run); }
      catch (error) {
        if (error.code !== 'network') throw error;
        log(JSON.stringify({ at: new Date().toISOString(), action: 'quota-network', id,
          proxyPort: account.environment?.proxyPort ?? null, attempt, exitCode: error.exitCode,
          httpStatus: error.status, tunnelStatus: error.tunnel, ...error.timings }));
        if ((error.exitCode !== 28 && !proxyHandshakeFailed(error)) || attempt >= 2 || error.status >= 400 || error.tunnel >= 400) throw error;
        await delay(500);
      }
    }
  }
  const [usage, subscription] = await Promise.all([
    readUsage(),
    accountId && !usageOnly ? requestJson(subscriptionPath, options, run).catch(() => null) : null,
  ]);
  if (usage?.account_id !== accountId || !samePlan(usage.plan_type, plan)) {
    throw Object.assign(new Error(mismatch), { code: 'workspace_mismatch' });
  }
  return normalizeUsage(usage, subscription);
}
