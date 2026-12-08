import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { validId } from '../pool/accounts.mjs';

const digest = (key) => createHash('sha256').update(key).digest();
const keyFormat = /^uma\.([a-z0-9-]{1,64})\.([a-f0-9]{64})$/;

export function keyStore(root, { pool = false } = {}) {
  const directory = join(root, pool ? 'admin-pool-key' : 'admin-keys');
  const path = (id) => {
    if (!validId(id)) throw new Error('Invalid key owner');
    return join(directory, id);
  };
  const privateDirectory = (target) => {
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) {
      throw new Error('Invalid private key directory');
    }
    return true;
  };

  function read(id) {
    if (!privateDirectory(root) || !privateDirectory(directory)) return;
    let fd;
    try {
      fd = openSync(path(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 || stat.size !== 64) {
        throw new Error('Invalid key record');
      }
      const hash = readFileSync(fd, 'ascii');
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid key record');
      return { hash: Buffer.from(hash, 'hex'), createdAt: stat.mtime.toISOString() };
    } finally { closeSync(fd); }
  }

  return {
    authorize(key) {
      const id = pool ? (/^uma-pool\.[a-f0-9]{64}$/.test(key) ? 'pool' : undefined) : keyFormat.exec(key)?.[1];
      if (!validId(id)) return;
      const row = read(id);
      if (row && timingSafeEqual(row.hash, digest(key))) return id;
    },
    metadata(ids) {
      return ids.flatMap(id => {
        const row = read(id);
        return row ? [{ id, createdAt: row.createdAt }] : [];
      });
    },
    create(id) {
      const destination = path(id);
      if (!privateDirectory(root)) throw new Error('Missing account directory');
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (!privateDirectory(directory)) throw new Error('Missing key directory');
      const key = `${pool ? 'uma-pool' : `uma.${id}`}.${randomBytes(32).toString('hex')}`;
      const temporary = join(directory, `.${randomBytes(16).toString('hex')}.tmp`);
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        try {
          writeFileSync(fd, digest(key).toString('hex'));
          fsyncSync(fd);
        } finally { closeSync(fd); }
        renameSync(temporary, destination);
      } finally {
        try { unlinkSync(temporary); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return { id, key };
    },
    revoke(id) {
      if (!privateDirectory(root) || !privateDirectory(directory)) return;
      try { unlinkSync(path(id)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
  };
}
