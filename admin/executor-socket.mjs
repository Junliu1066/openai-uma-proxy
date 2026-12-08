import { execFile } from 'node:child_process';
import { connect } from 'node:net';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const denied = () => new Error('无法验证固定执行器连接');

// local.sh launches the digest-checked cli-proxy-api as its direct child. Check
// ownership of this exact, already-connected peer before HTTP can write a key.
export async function ownsExecutorSocket(pid, socket, run = exec) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || socket.localAddress !== '127.0.0.1' || socket.remoteAddress !== '127.0.0.1') return false;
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
  if (!live()) { callback(denied()); return; }
  const socket = connect({host:'127.0.0.1', port:row.port});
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
    try { finish(await ownsExecutorSocket(current.child.pid, socket) && live() && !socket.destroyed); }
    catch { failed(); }
  });
}
