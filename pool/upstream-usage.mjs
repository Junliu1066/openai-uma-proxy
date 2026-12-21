import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { retryTime } from './retry-time.mjs';

// Pass credentials on stdin, never in argv. Keep only transport metadata on errors.
const host = 'https://chatgpt.com';
const limitBytes = 64 * 1024;
const statusMarker = '__uma_status__';

function config(lines) {
  return lines.map(([key, value]) => value === undefined
    ? key
    : `${key} = "${String(value).replace(/["\\]/g, character => `\\${character}`)}"`).join('\n') + '\n';
}

export function requestJson(path, {
  token, accountId, proxy, targetUrl = host, timeout = 12000, signal, now = Date.now,
}, run = spawn) {
  signal?.throwIfAborted();
  const url = new URL(path, targetUrl);
  const lines = [
    ['url', url.href], ['silent'], ['show-error'], ['max-time', Math.ceil(timeout / 1000)],
    ['header', 'accept: application/json'], ['header', `authorization: Bearer ${token}`],
    ...(accountId ? [['header', `chatgpt-account-id: ${accountId}`]] : []),
    ...(proxy ? [['proxy', proxy], ['noproxy', '']] : []),
    ['write-out', `${statusMarker}%{http_code}|%{http_connect}|%{time_connect}|` +
      '%{time_appconnect}|%{time_starttransfer}|%{time_total}|%header{retry-after}'],
  ];
  return new Promise((resolve, reject) => {
    const curl = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'curl.exe') : '/usr/bin/curl';
    const child = run(curl, ['-q', '--config', '-'], { stdio: ['pipe', 'pipe', 'pipe'], signal, windowsHide:true });
    child.stdin.once?.('error', reject);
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
      const retryAt = fields.length === 7 && (status === 429 || status === 503)
        ? retryTime(fields[6].trim(), now()) : null;
      const retry = retryAt === null ? {} : { retryAt };
      if (code !== 0) {
        return reject(Object.assign(new Error('未能连接上游'), { code: 'network', exitCode: code, ...retry,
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
      if (status < 200 || status >= 300) {
        return reject(Object.assign(new Error(`上游 HTTP ${status}`), { status, ...retry }));
      }
      try { resolve(JSON.parse(body.slice(0, split))); }
      catch { reject(Object.assign(new Error('上游返回了无法解析的内容'), { code: 'parse' })); }
    });
    child.stdin.end(config(lines));
  });
}
