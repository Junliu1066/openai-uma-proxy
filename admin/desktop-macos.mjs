import { execFile, spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createConnection } from 'node:net';

const execute = promisify(execFile);
const command = (path, args) => execute(path, args, { env: { PATH: '/usr/bin:/bin' }, timeout: 15000 });
const requirement = 'anchor apple generic and identifier "com.openai.codex" and certificate leaf[subject.OU] = "2DC432GLL2"';

export async function installed(run = command, load = readFile, executable = access) {
  for (const bundle of ['/Applications/ChatGPT.app', '/Applications/Codex.app']) {
    try {
      await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R=' + requirement, bundle]);
      const contents = join(bundle, 'Contents'), resources = join(contents, 'Resources');
      const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', join(contents, 'Info.plist')]);
      const name = stdout.trim();
      if (!['ChatGPT', 'Codex'].includes(name)) continue;
      const app = join(contents, 'MacOS', name);
      const binary = join(resources, 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex');
      await executable(app, 1);
      await executable(binary, 1);
      // Reject clients without the isolation switches. These markers are a
      // compatibility filter, not evidence that a window used the account.
      const archive = await load(join(resources, 'app.asar'));
      if (['CODEX_ELECTRON_USER_DATA_PATH', 'CODEX_HOME', '--user-data-dir', 'CODEX_APP_SERVER_FORCE_CLI']
        .every(key => archive.includes(key))) return { app, binary };
    } catch { /* Try the other standard bundle without disclosing private paths. */ }
  }
  throw new Error('Unsupported desktop');
}

export async function localProxy(port, signal) {
  const socket = createConnection({ host: '127.0.0.1', port });
  try { await once(socket, 'connect', { signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]) }); }
  finally { socket.destroy(); }
}

export function startDesktop(app, { args, cwd, env }) {
  const child = spawn(app, args, { cwd, env, detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

// Query only the recorded PID. A missing or reused PID is never a reason to
// activate or kill an unrelated process. Uncertain ownership fails closed.
export async function processState(pid, app, settings, run = command) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid PID');
  let commandLine;
  try { commandLine = (await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='])).stdout.trim(); }
  catch (error) { if (error.code === 1 && !error.stderr?.trim()) return 'gone'; throw error; }
  if (!commandLine.startsWith(app + ' ') || !(' ' + commandLine + ' ').includes(' ' + settings.args[0] + ' ')) return 'unknown';
  if (!(' ' + commandLine + ' ').includes(' ' + settings.args[1] + ' ')) return 'wrong_proxy';
  try {
    // The signed bin/codex wrapper execs bin/../CodexCLI.app/... verbatim.
    // Match only that spelling or the canonical executable in this bundle.
    const base = join(dirname(dirname(app)), 'Resources', 'codex-cli');
    const escaped = base.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
    const executable = '^' + escaped + '/(bin/\\.\\./)?CodexCLI\\.app/Contents/MacOS/codex';
    await run('/usr/bin/pgrep', ['-P', String(pid), '-f',
      executable + '([[:space:]]+-c[[:space:]]+[^[:space:]]+)*[[:space:]]+app-server([[:space:]]|$)']);
    return 'running';
  } catch (error) { if (error.code === 1) return 'starting'; throw error; }
}
