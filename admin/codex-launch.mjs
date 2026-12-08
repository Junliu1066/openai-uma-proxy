import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const bundle = 'com.openai.codex';
// This archive's own multi-instance launcher sets both environment paths and --user-data-dir.
const desktopArchive = '05840a4e07133d80d22cb1653841c1679c903090bd230d0f59f523f0be1541ce';
// A confirmed window-launch contract alone does not prove model-provider isolation.
// Admit an archive only after a real two-account GUI/model round trip has been recorded.
const verifiedDesktopProviders = new Set();
const errors = {
  client_not_found: '未找到 Codex 客户端，请安装后重试。',
  isolation_unverified: '无法确认此版本支持独立会话，未打开客户端。请使用已验证版本。',
  launch_failed: '未能准备或打开客户端。请检查本机安装及私有目录权限后重试。',
  launch_unknown: '本机未确认是否已打开。请先查看本机窗口，再决定是否重试。',
};
export class LaunchError extends Error {
  constructor(code) { super(errors[code]); this.code = code; }
}
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
function privateDir(path) {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700) throw new Error('非私有目录');
}
function make(path) { mkdirSync(path, { mode: 0o700 }); return path; }
const put = (path, text, mode = 0o600) => writeFileSync(path, text, { mode, flag: 'wx' });

export async function findClient(target) {
  if (process.platform !== 'darwin') throw new LaunchError('isolation_unverified');
  if (target === 'cli') {
    for (const binary of [join(homedir(), '.npm-global/bin/codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex']) {
      try { accessSync(binary, constants.X_OK); } catch { continue; }
      return binary;
    }
    throw new LaunchError('client_not_found');
  }
  const candidates = ['/Applications/ChatGPT.app', '/Applications/Codex.app'];
  for (const app of candidates) {
    let id;
    try { id = (await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(app, 'Contents/Info.plist')])).stdout.trim(); } catch { continue; }
    if (id !== bundle) continue;
    try {
      const asar = join(app, 'Contents/Resources/app.asar');
      if (statSync(asar).size < 64 * 1024 * 1024) {
        const digest = createHash('sha256').update(readFileSync(asar)).digest('hex');
        if (digest === desktopArchive && verifiedDesktopProviders.has(digest)) return app;
      }
    } catch { /* Cannot verify the installed multi-instance contract. */ }
    throw new LaunchError('isolation_unverified');
  }
  throw new LaunchError('client_not_found');
}

export async function launchCodex({ root, id, target, key, port, model, catalog }, { find = findClient, open = run } = {}) {
  const client = await find(target);
  let args;
  try {
    // Each launch has a new login store, untrusted-project-free working directory and Electron lock namespace.
    privateDir(root);
    const sessions = join(root, 'codex-sessions');
    try { make(sessions); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    privateDir(sessions);
    const session = mkdtempSync(join(sessions, id + '-'));
    const home = make(join(session, 'codex')), work = make(join(session, 'workspace'));
    const config = `model_provider = "uma_fixed"\nmodel = ${JSON.stringify(model)}\ncli_auth_credentials_store = "file"\nforced_login_method = "api"\n[model_providers.uma_fixed]\nname = "UMA"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = true\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n[analytics]\nenabled = false\n`;
    let catalogConfig = '';
    if (target === 'cli') {
      const path = join(home, 'models.json');
      if (!Array.isArray(catalog) || !catalog.length) throw new Error('Missing scoped catalog');
      put(path, JSON.stringify({ models: catalog }));
      catalogConfig = `model_catalog_json = ${JSON.stringify(path)}\n`;
    }
    put(join(home, 'config.toml'), catalogConfig + config);
    put(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: key }));
    if (target === 'desktop') {
      const userData = make(join(session, 'electron'));
      args = ['-n', '--env', 'CODEX_HOME=' + home, '--env', 'CODEX_ELECTRON_USER_DATA_PATH=' + userData, client, '--args', '--user-data-dir=' + userData];
    } else {
      const script = join(session, 'Codex.command');
      const path = [dirname(client), dirname(process.execPath), '/usr/bin', '/bin'].join(':');
      put(script, `#!/bin/sh\numask 077\ncd ${shellQuote(work)} || exit 1\nexec /usr/bin/env -i HOME=${shellQuote(session)} CODEX_HOME=${shellQuote(home)} PATH=${shellQuote(path)} TERM="\u0024{TERM:-xterm-256color}" LANG=en_US.UTF-8 ${shellQuote(client)} --strict-config -C ${shellQuote(work)}\n`, 0o700);
      args = ['-b', 'com.apple.Terminal', script];
    }
  } catch { throw new LaunchError('launch_failed'); }
  try { await open('/usr/bin/open', args, { timeout: 8000, env: { PATH: '/usr/bin:/bin' } }); }
  catch (e) { throw new LaunchError(e.killed || e.code === 'ETIMEDOUT' ? 'launch_unknown' : 'launch_failed'); }
}
