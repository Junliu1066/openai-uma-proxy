import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { readCredential } from '../pool/credential-reader.mjs';
import { samePlan, mismatch } from '../pool/workspace-claims.mjs';
import { rawQuotaPercent } from '../pool/quota-cycles.mjs';
import { proxyFor, readAccounts } from '../pool/account-catalog.mjs';
import { requestJson } from '../pool/upstream-usage.mjs';
export { requestJson };

// Read-only view of the account's own ChatGPT subscription and rate-limit windows.
const paths = { usage: '/backend-api/wham/usage', subscription: '/backend-api/subscriptions' };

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

export { readCredential };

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

export function proxyHandshakeFailed(error) {
  return error.code === 'network' && error.exitCode === 35 && error.tunnel === 200 &&
    error.status === undefined && error.timings?.tlsMs === 0 && error.timings?.firstByteMs === 0;
}

export const quotaBindingRequired = '账号尚未绑定独立出口，无法读取额度。';

export async function fetchQuota(root, id, {
  usageOnly = false, run = spawn, signal, log = message => console.warn(message), now = Date.now,
} = {}) {
  signal?.throwIfAborted();
  const account = readAccounts(root).find(row => row.id === id);
  if (!account) throw new Error('账号未登记。');
  if (!account.environment) throw new Error(quotaBindingRequired);
  if (!account.enabled && usageOnly) throw new Error('停用账号仅支持通过已绑定出口手动读取额度。');
  const { token, accountId, plan } = readCredential(root, id);
  const options = { token, accountId, proxy: proxyFor(account.environment), signal, now };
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
        await delay(500, undefined, {signal});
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
