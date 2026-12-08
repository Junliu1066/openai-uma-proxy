import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { proxyFor } from '../pool/accounts.mjs';

async function chromePath() {
  for (const base of ['/Applications', join(homedir(), 'Applications')]) {
    const path = join(base, 'Google Chrome.app/Contents/MacOS/Google Chrome');
    try { await access(path); return path; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new Error('Chrome unavailable');
}

// Only check the bound local listener. This cannot establish the public exit IP.
async function listening(port, signal) {
  const socket = createConnection({ host: '127.0.0.1', port });
  try { await once(socket, 'connect', { signal }); }
  finally { socket.destroy(); }
}

// Chrome's inherited pipes carry NUL-delimited JSON. Only create an off-the-record
// context and its window. Never attach to a page, inspect it or log protocol data.
function openWindow(child, url, proxy, bypass, signal, ready, stop) {
  const [, , , input, output] = child.stdio;
  input.on('error', stop);
  output.on('error', stop);
  output.on('end', stop);
  const send = (id, method, params) => input.write(JSON.stringify({ id, method, params }) + '\0');
  let buffer = '', expected = 1;
  output.setEncoding('utf8');
  output.on('data', chunk => {
    if (!expected || signal.aborted) return;
    buffer += chunk;
    if (buffer.length > 65536) return stop();
    while (expected && buffer.includes('\0')) {
      const end = buffer.indexOf('\0');
      let reply;
      try { reply = JSON.parse(buffer.slice(0, end)); } catch { return stop(); }
      buffer = buffer.slice(end + 1);
      if (reply?.id !== expected) continue;
      if (reply.error) return stop();
      if (expected === 1) {
        const browserContextId = reply.result?.browserContextId;
        if (typeof browserContextId !== 'string' || !browserContextId) return stop();
        expected = 2;
        send(2, 'Target.createTarget', { browserContextId, url, newWindow: true });
        url = undefined;
      } else {
        if (typeof reply.result?.targetId !== 'string' || !reply.result.targetId) return stop();
        expected = 0;
        buffer = '';
        ready();
      }
    }
  });
  send(1, 'Target.createBrowserContext', { disposeOnDetach: true, proxyServer: proxy, proxyBypassList: bypass });
}

export function openPrivateLogin(url, port, signal, {
  find = chromePath, run = spawn, check = listening, temp = tmpdir(), timeout = 10000,
} = {}) {
  const ready = Promise.withResolvers();
  const closed = (async () => {
    let profile, child, killTimer, stopping = false;
    const startup = new AbortController();
    const stop = () => {
      if (stopping) return;
      stopping = true;
      startup.abort();
      ready.resolve(false);
      if (child?.pid && child.exitCode == null && child.signalCode == null) {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
        }, 2000);
      }
    };
    const timer = setTimeout(stop, timeout);
    signal.addEventListener('abort', stop);
    try {
      if (signal.aborted || !Number.isInteger(port) || port < 1 || port > 65535) return;
      await check(port, startup.signal);
      const chrome = await find();
      if (stopping) return;
      profile = await mkdtemp(join(temp, 'uma-login-'));
      if (stopping) return;
      const proxy = proxyFor({ proxyPort: port }), bypass = 'localhost;127.0.0.1;[::1]';
      child = run(chrome, [
        '--user-data-dir=' + profile, '--disk-cache-dir=' + join(profile, 'cache'),
        '--no-first-run', '--no-default-browser-check', '--disable-background-mode',
        '--disable-sync', '--disable-extensions', '--no-startup-window', '--remote-debugging-pipe',
        '--proxy-server=' + proxy, '--proxy-bypass-list=' + bypass,
      ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
      const ended = new Promise(resolve => child.once('close', resolve));
      child.on('error', stop);
      try {
        openWindow(child, url, proxy, bypass, startup.signal, () => {
          clearTimeout(timer);
          ready.resolve(!stopping);
        }, stop);
        url = undefined;
      } catch { stop(); }
      await ended;
    } catch {
      // Launch failures may include private paths or arguments. Return only a fixed failure.
      stop();
    } finally {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', stop);
      ready.resolve(false);
      if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  })();
  return { ready: ready.promise, closed };
}
