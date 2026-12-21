import { privateAccess } from '../pool/private-access.mjs';
import { spawn } from 'node:child_process';
import { access, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { checkEgress, proxyFor, validId } from '../pool/accounts.mjs';

async function chromePath() {
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA].filter(Boolean)) {
      const exe = join(base,'Google','Chrome','Application','chrome.exe');
      try { await access(exe); return exe; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    throw Error('Chrome unavailable');
  }
  for (const base of ['/Applications', join(homedir(), 'Applications')]) {
    const path = join(base, 'Google Chrome.app/Contents/MacOS/Google Chrome');
    try { await access(path); return path; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new Error('Chrome unavailable');
}

async function privateDirectory(path, create = false) {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const info = await lstat(path);
  if (!info.isDirectory() || !privateAccess(path,info,0,0o077)) throw Error('unsafe directory');
}

export async function boundProfile(root, row, check = checkEgress) {
  if (!validId(row?.id) || !row.environment) throw Error('binding');
  const { proxyPort, locale, timezone } = row.environment;
  const accounts = join(root, 'accounts'), account = join(accounts, row.id);
  const profile = join(account, 'oauth-chrome');
  await privateDirectory(root);
  await privateDirectory(accounts);
  await privateDirectory(account);
  const [{ ip }] = await check([row]);
  await privateDirectory(profile, true);
  const path = join(profile, 'uma-binding');
  const digest = createHash('sha256').update(JSON.stringify([ip, proxyPort, locale, timezone])).digest('hex');
  try { await writeFile(path, digest, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const info = await lstat(path);
    if (!info.isFile() || !privateAccess(path,info,0,0o077) ||
        await readFile(path, 'utf8') !== digest) throw Object.assign(Error('binding changed'), {code:'BINDING_CHANGED'});
  }
  return profile;
}

// Use Chrome's default context inside this account's private profile. The pipe
// keeps the OAuth URL out of process arguments and exposes no debugging port.
export function openAccountBrowser(root, row, url, signal, {
  find = chromePath, run = spawn, check = checkEgress, timeout = 20000,
} = {}) {
  const ready = Promise.withResolvers();
  let child, killTimer, stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    ready.resolve({ opened:false, message:'专属 Chrome 未能打开，请检查代理和浏览器后重试。' });
    if (child?.pid && child.exitCode == null && child.signalCode == null) {
      const pipe = child.stdio[3];
      if (pipe?.writable) pipe.write(JSON.stringify({id:5,method:'Browser.close'}) + '\0');
      else child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
      }, 6000);
    }
  };
  const closed = (async () => {
    const timer = setTimeout(stop, timeout);
    signal.addEventListener('abort', stop);
    try {
      if (signal.aborted) return;
      let profile;
      try { profile = await boundProfile(root, row, check); }
      catch (error) {
        ready.resolve({opened:false, message:error.code === 'BINDING_CHANGED'
          ? '公网 IP 或账号代理环境与首次授权不同，已拦截。请恢复原出口后重试。'
          : '无法核对公网 IP 或读取账号浏览器配置，已拦截。请检查绑定代理后重试。'});
        return;
      }
      const chrome = await find();
      if (stopping) return;
      const { locale, timezone } = row.environment;
      child = run(chrome, [
        '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
        '--disable-background-mode', '--disable-sync', '--disable-extensions',
        '--no-startup-window', '--remote-debugging-pipe', '--disable-quic',
        '--proxy-server=' + proxyFor(row.environment),
        '--proxy-bypass-list=localhost;127.0.0.1;[::1]', '--lang=' + locale.split('.')[0].replace('_','-'),
      ], { env: { ...process.env, LANG:locale, LC_ALL:locale, TZ:timezone },
        stdio: ['ignore','ignore','ignore','pipe','pipe'] });
      const ended = new Promise(resolve => child.once('close', resolve));
      child.on('error', stop);
      const [, , , input, output] = child.stdio;
      input.on('error', stop);
      output.on('error', stop);
      output.on('end', stop);
      const send = (id, method, params, sessionId) => input.write(JSON.stringify({id,method,params,sessionId}) + '\0');
      let buffer = '', expected = 1, targetId;
      output.setEncoding('utf8');
      output.on('data', chunk => {
        if (!expected || stopping) return;
        buffer += chunk;
        if (buffer.length > 65536) return stop();
        while (expected && buffer.includes('\0')) {
          const end = buffer.indexOf('\0');
          let reply;
          try { reply = JSON.parse(buffer.slice(0,end)); } catch { return stop(); }
          buffer = buffer.slice(end+1);
          if (reply?.id !== expected) continue;
          if (reply.error) return stop();
          if (expected === 1) {
            targetId = reply.result?.targetId;
            if (!targetId) return stop();
            expected = 2;
            send(2,'Target.attachToTarget',{targetId,flatten:true});
          } else if (expected === 2) {
            if (!reply.result?.sessionId) return stop();
            expected = 3;
            send(3,'Page.navigate',{url},reply.result.sessionId);
            url = undefined;
          } else if (expected === 3) {
            if (reply.result?.errorText || !reply.result?.frameId) {
              ready.resolve({opened:false,message:'专属 Chrome 无法通过绑定代理加载授权页，请检查网络后重试。'});
              return stop();
            }
            expected = 4;
            send(4,'Target.activateTarget',{targetId});
          } else {
            expected = 0;
            clearTimeout(timer);
            ready.resolve({opened:true});
          }
        }
      });
      send(1,'Target.createTarget',{url:'about:blank',newWindow:true});
      await ended;
    } catch { stop(); }
    finally {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', stop);
      ready.resolve({opened:false,message:'专属 Chrome 已关闭，请重试。'});
    }
  })();
  return {ready:ready.promise,closed};
}

// One browser belongs to one OAuth attempt. A retry first closes only that
// attempt's Chrome, so Chrome cannot silently reuse a process with other flags.
export async function showLoginBrowser(login, root, accounts, open = openAccountBrowser, label = '专属 Chrome') {
  if (login.opening) return login.opening;
  const url = login.url;
  const active = () => login.phase === 'running' && login.url === url && Boolean(url);
  async function launch() {
    login.browserAbort?.abort();
    await login.browser;
    if (!active()) return {opened:false, message:'本次授权已结束。'};
    const row = accounts().find(item => item.id === login.id);
    if (!row?.environment || row.environment.proxyPort !== login.proxyPort) {
      return {opened:false,message:'账号出口缺失或已变更，请重新发起授权。'};
    }
    const controller = login.browserAbort = new AbortController();
    const handle = await open(root, row, url, controller.signal);
    login.browser = handle.closed;
    return await handle.ready;
  }
  login.message = `正在打开${label}…`;
  login.opening = launch().catch(() => ({opened:false,message:label === '专属 Chrome' ? '专属 Chrome 启动失败，请重试。' : '隐私浏览器启动失败，请重试。'}))
    .then(result => {
      if (active()) login.message = result.opened ? `已打开${label}，等待官方登录回调。` : result.message;
      return result;
    }).finally(() => { delete login.opening; });
  return login.opening;
}
