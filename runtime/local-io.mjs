import { bridgeEnv } from '../pool/account-catalog.mjs';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const accountsCli = fileURLToPath(new URL('../pool/accounts.mjs', import.meta.url));
const localScript = fileURLToPath(new URL('../local.sh', import.meta.url));
const defaultRoot = fileURLToPath(new URL('../.pool-state', import.meta.url));
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

function bridge(root, id, action, signal) {
  return spawn('/bin/bash', [localScript, '--pool-account', root, id, action], { stdio: 'ignore', env: bridgeEnv(), signal });
}

function exited(child) {
  return new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('exit', status => resolve(status === 0));
  });
}

function loopbackRequest(port, path, { key, body, timeout = 3000, extraHeaders = {}, cancel } = {}) {
  const headers = { ...extraHeaders };
  if (key) headers.authorization = `Bearer ${key}`;
  if (body) Object.assign(headers, {
    'content-type': 'application/json', 'content-length': Buffer.byteLength(body), accept: 'text/event-stream',
  });
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(timeout);
    const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
    const outgoing = request({ hostname: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', headers, signal, agent: false }, resolve);
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

function closeServer(server) {
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
}

function canonicalRoot(root) {
  const absolute = resolve(root);
  return join(realpathSync(dirname(absolute)), basename(absolute));
}

async function modelPayload(response, limit) {
  if (response.statusCode !== 200) {
    response.destroy();
    return [];
  }
  const parts = [];
  let size = 0;
  for await (const part of response) {
    size += part.length;
    if (size > limit) throw new Error('Model response too large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts, size).toString('utf8'));
}

async function modelIds(response) {
  if (response.statusCode !== 200) { response.destroy(); return []; }
  const { data } = await modelPayload(response, 256 * 1024);
  if (!Array.isArray(data)) throw new Error('Invalid model response');
  return [...new Set(data.map(row => row?.id).filter(id => typeof id === 'string' && modelPattern.test(id)))];
}

function portFree(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = result => { socket.destroy(); resolve(result); };
    socket.setTimeout(500, () => finish(false));
    socket.once('connect', () => finish(false));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'));
  });
}

export { accountsCli, localScript, defaultRoot, modelPattern, bridge, exited,
  loopbackRequest, closeServer, listen, canonicalRoot, modelPayload, modelIds, portFree };
