import { execFile } from 'node:child_process';
import { connect } from 'node:net';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const denied = () => new Error('无法验证固定执行器连接');

// local.sh launches the digest-checked cli-proxy-api as its direct child. Check
// ownership of this exact, already-connected peer before HTTP can write a key.
export async function ownsExecutorSocket(pid, socket, run = exec, platform = process.platform) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || socket.localAddress !== '127.0.0.1' || socket.remoteAddress !== '127.0.0.1') return false;
  if (platform === 'win32') {
    // The Windows bridge starts the verified executable directly, not through a shell.
    const netstat = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
    const {stdout} = await run(netstat, ['-ano','-p','tcp'], {windowsHide:true, timeout:2500, maxBuffer:4*1024*1024});
    const peer = `TCP 127.0.0.1:${socket.remotePort} 127.0.0.1:${socket.localPort} ESTABLISHED ${pid}`;
    return stdout.split('\n').some(line => line.trim().replace(/\s+/g,' ') === peer);
  }
  const peer = `n127.0.0.1:${socket.remotePort}->127.0.0.1:${socket.localPort}`;
  const options = {timeout:1500, maxBuffer:64*1024};
  const {stdout: children} = await run('/usr/bin/pgrep', ['-P', String(pid), '-x', 'cli-proxy-api'], options);
  const executor = children.trim();
  if (!/^[1-9]\d*$/.test(executor)) return false;
  const {stdout} = await run('/usr/sbin/lsof', ['-nP','-a','-p',executor,`-iTCP:${socket.remotePort}`,'-sTCP:ESTABLISHED','-Fn'], options);
  return stdout.split('\n').includes(peer);
}

export function executorConnection(instance, row, callback) {
  const current = instance(row.id);
  const live = () => current?.phase === 'running' && current.port === row.port && instance(row.id) === current && !current.child.killed && current.child.exitCode === null;
  verifiedConnection(row.port, current?.child.pid, live, callback);
}

export function verifiedConnection(port, pid, live, callback, platform = process.platform) {
  if (!pid || !live()) { callback(denied()); return; }
  const socket = connect({host:'127.0.0.1', port});
  let settled = false;
  const finish = ok => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.removeListener('error', failed);
    if (!ok) { socket.destroy(); callback(denied()); }
    else callback(null, socket);
  };
  const failed = () => finish(false);
  const timer = setTimeout(failed, 4000);
  socket.once('error', failed);
  socket.once('connect', async () => {
    try { finish(await ownsExecutorSocket(pid, socket, exec, platform) && live() && !socket.destroyed); }
    catch { failed(); }
  });
}
