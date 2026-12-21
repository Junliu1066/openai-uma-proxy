import { privateAccess } from '../pool/private-access.mjs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ttl = 60 * 60_000;
const hex = size => randomBytes(size).toString('hex');
const mac = (secret, text) => createHmac('sha256', secret).update(text).digest('hex');
function privateDir(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || !privateAccess(path,stat,0o700,0o7777)) throw new Error('非私有目录');
}
export function launchKeys(root, validId) {
  const dir = join(root, 'codex-launch-keys');
  function secret(id, create = false) {
    if (!validId(id)) throw new Error('无效账号');
    privateDir(root);
    if (create) { try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
    privateDir(dir);
    const path = join(dir, id);
    if (create && !lstatSync(path, { throwIfNoEntry: false })) {
      const tmp = join(dir, '.' + hex(16));
      writeFileSync(tmp, hex(32), { flag: 'wx', mode: 0o600 });
      try { linkSync(tmp, path); } catch (e) { if (e.code !== 'EEXIST') throw e; } finally { unlinkSync(tmp); }
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size !== 64 || !privateAccess(path,st,0o600,0o7777)) throw new Error('非私有签名记录');
      const key = readFileSync(fd, 'ascii');
      if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('签名记录无效');
      return key;
    } finally { closeSync(fd); }
  }
  return {
    issue(id, now, modelsOnly = false) {
      const prefix = `${modelsOnly ? 'launchcheck' : 'launch'}.${id}.${now + (modelsOnly ? 5000 : ttl)}.${hex(16)}`;
      return `${prefix}.${mac(secret(id, true), prefix)}`;
    },
    authorize(token, path, now) {
      if (!['/v1/responses', '/v1/models'].includes(path)) return;
      if (token.startsWith('launchcheck.') && path !== '/v1/models') return;
      const m = /^(?:launch|launchcheck)\.([a-z0-9-]{1,64})\.(\d{1,16})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(token);
      if (!m || !validId(m[1]) || Number(m[2]) <= now || Number(m[2]) > now + ttl) return;
      try {
        const expected = mac(secret(m[1]), token.slice(0, -65));
        if (timingSafeEqual(Buffer.from(expected), Buffer.from(m[4]))) return m[1];
      } catch { /* Missing or unsafe signing state: deny. */ }
    },
    proof(id, nonce) {
      if (!validId(id) || !/^[a-f0-9]{32}$/.test(nonce)) return;
      try { return mac(secret(id), 'gateway/' + nonce); } catch { return; }
    },
  };
}
