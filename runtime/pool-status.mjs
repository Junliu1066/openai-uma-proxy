import { createConnection, createServer } from 'node:net';
import { lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';

// The existing pool root is private (0700). Serve only current, sanitized routing
// state on demand. A stopped resident cannot leave a stale "healthy" snapshot.
const socketPath = root => join(root, 'pool-status.sock');

async function listenPrivate(path, server) {
  if (Buffer.byteLength(path) > 103) throw new Error('号池状态目录路径过长');
  // Only the owner of the already-bound gateway port reaches this point.
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old?.isSocket() && old.uid === process.getuid()) unlinkSync(path);
  server.listen(path);
  await once(server, 'listening');
  return server;
}

export function servePoolStatus(root, snapshot) {
  return listenPrivate(socketPath(root), createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(1500, () => socket.destroy());
    socket.end(JSON.stringify(snapshot()));
  }));
}

// A separate owner-only socket keeps the status stream read-only and compatible.
const recoveryPath = root => join(root, 'recover.sock');
async function readMessage(socket) {
  const chunks = [];
  let size = 0;
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) throw new Error('复测消息过长');
    chunks.push(chunk);
    if (chunk.includes(10)) break;
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export function serveRecovery(root, recover) {
  return listenPrivate(recoveryPath(root), createServer(async socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(1500, () => socket.destroy());
    try {
      const { id, model } = await readMessage(socket);
      socket.setTimeout(20000);
      socket.end(JSON.stringify(await recover(id, model)));
    } catch (error) { console.warn("复测通信失败", error.name, error.code); socket.destroy(); }
  }));
}

export async function requestRecovery(root, id, model) {
  const socket = createConnection(recoveryPath(root));
  socket.setTimeout(20000, () => socket.destroy(new Error('复测结果读取超时')));
  try {
    socket.write(JSON.stringify({ id, model }) + '\n');
    return await readMessage(socket);
  } finally { socket.destroy(); }
}

export async function readPoolStatus(root) {
  const socket = createConnection(socketPath(root));
  socket.setTimeout(1000, () => socket.destroy(new Error('状态读取超时')));
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of socket) {
      size += chunk.length;
      if (size > 1024 * 1024) return null;
      chunks.push(chunk);
    }
    const status = JSON.parse(Buffer.concat(chunks).toString());
    return Array.isArray(status.faults) && Array.isArray(status.running) ? status : null;
  } catch { return null; }
  finally { socket.destroy(); }
}
