import { privateAccess } from '../pool/private-access.mjs';
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { validId } from '../pool/account-catalog.mjs';

const digest = key => createHash('sha256').update(key).digest();
const versionOf = hash => digest(hash).toString('hex');
const keyFormat = /^uma\.([a-z0-9-]{1,64})\.[a-f0-9]{64}$/;
const recordFormat = /^[a-f0-9]{64}(?::[a-f0-9]{24}:[a-f0-9]{32}:(?:[a-f0-9]{2}){64,140})?$/;

function privateDirectory(target) {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || !privateAccess(target,stat,0o700,0o7777)) {
    throw new Error('Invalid private key directory');
  }
  return true;
}

function privateFile(target) {
  let fd;
  try { fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateAccess(target,stat,0o600,0o7777) || stat.size > 512) {
      throw new Error('Invalid key record');
    }
    return { bytes: readFileSync(fd), createdAt: stat.mtime.toISOString() };
  } finally { closeSync(fd); }
}

function readRecord(target) {
  const file = privateFile(target);
  if (!file) return;
  const text = file.bytes.toString('utf8');
  if (!recordFormat.test(text)) throw new Error('Invalid key record');
  const [hash, iv, tag, ciphertext] = text.split(':').map(value => Buffer.from(value, 'hex'));
  return { hash, iv, tag, ciphertext, createdAt: file.createdAt };
}

function stage(target, data) {
  const fd = openSync(target, 'wx', 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function remove(target) {
  try { unlinkSync(target); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function conflict(code) {
  throw Object.assign(new Error(code), { code });
}

export function keyStore(root, { pool = false, beforeCreate } = {}) {
  const directory = join(root, pool ? 'admin-pool-key' : 'admin-keys');
  const sidecar = id => join(directory, `.${id}.enc`);
  const path = id => {
    if (!validId(id) || (pool && id !== 'pool')) throw new Error('Invalid key owner');
    return join(directory, id);
  };

  function wrappingKey(lock) {
    const target = join(root, '.admin-key-vault');
    let vault = privateFile(target);
    if (!vault && lock) {
      // Different owners may initialize the shared vault concurrently. Never replace it.
      const temporary = join(lock, 'vault');
      stage(temporary, randomBytes(32));
      try { linkSync(temporary, target); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      finally { remove(temporary); } // A published vault must have just one link before validation.
      vault = privateFile(target);
    }
    if (vault?.bytes.length !== 32) throw new Error('Invalid key vault');
    return vault.bytes;
  }

  function read(id) {
    const target = path(id);
    if (privateDirectory(root) && privateDirectory(directory)) return readRecord(target);
  }

  function version(id) {
    const row = read(id);
    return row ? versionOf(row.hash) : null;
  }

  function prepareKey(id, lock, includeVersion) {
    if (!pool && lstatSync(join(root, '.accounts.lock'), { throwIfNoEntry: false })) conflict('key_busy');
    beforeCreate?.(id);
    const key = `${pool ? 'uma-pool' : `uma.${id}`}.${randomBytes(32).toString('hex')}`;
    const hash = digest(key);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', wrappingKey(lock), iv);
    cipher.setAAD(Buffer.from(`${pool}:${id}`));
    const ciphertext = Buffer.concat([cipher.update(key), cipher.final()]);
    stage(join(lock, 'record'), hash.toString('hex'));
    stage(join(lock, 'encrypted'), [hash, iv, cipher.getAuthTag(), ciphertext].map(b => b.toString('hex')).join(':'));
    return includeVersion ? { id, key, version: versionOf(hash) } : { id, key };
  }

  function change(id, expectedVersion, issue) {
    const destination = path(id);
    if (!privateDirectory(root)) {
      if (issue) throw new Error('Missing account directory');
      if (expectedVersion != null) conflict('key_changed');
      return;
    }
    if (issue) {
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    if (!privateDirectory(directory)) {
      if (issue) throw new Error('Missing key directory');
      if (expectedVersion != null) conflict('key_changed');
      return;
    }
    const lock = join(directory, `.${id}.lock`);
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if (error.code === 'EEXIST') conflict('key_busy');
      throw error;
    }
    const previous = join(lock, 'previous');
    const encrypted = sidecar(id);
    let committed = false;
    let restoring = false;
    try {
      if (expectedVersion !== undefined && version(id) !== expectedVersion) conflict('key_changed');
      const result = issue ? prepareKey(id, lock, expectedVersion !== undefined) : undefined;
      // Only the digest authorizes. Publish it last, retaining the old sidecar
      // until commit so even a failed final rename leaves the old key readable.
      const backup = !!privateFile(encrypted);
      if (backup) linkSync(encrypted, previous);
      if (issue) renameSync(join(lock, 'encrypted'), encrypted);
      else remove(encrypted);
      try {
        if (issue) renameSync(join(lock, 'record'), destination);
        else remove(destination);
      } catch (error) {
        // If rollback itself fails, retain the backup and lock for recovery.
        restoring = true;
        if (backup) renameSync(previous, encrypted);
        else remove(encrypted);
        restoring = false;
        throw error;
      }
      committed = true;
      return result;
    } finally {
      if (!restoring) {
        try {
          for (const name of ['record', 'encrypted', 'vault', 'previous']) remove(join(lock, name));
          rmdirSync(lock);
        } catch (error) {
          if (!committed) throw error;
          // Never report a committed rotation as failed and invite a blind retry.
          process.emitWarning('密钥已提交，清理写锁失败；请检查密钥目录。');
        }
      }
    }
  }

  return {
    authorize(key) {
      const id = pool ? (/^uma-pool\.[a-f0-9]{64}$/.test(key) ? 'pool' : undefined) : keyFormat.exec(key)?.[1];
      if (!validId(id)) return;
      const row = read(id);
      if (row && timingSafeEqual(row.hash, digest(key))) return id;
    },
    reveal(id) {
      const row = read(id);
      if (!row) return null;
      const sealed = row.ciphertext ? row : readRecord(sidecar(id));
      if (!sealed?.ciphertext || !timingSafeEqual(row.hash, sealed.hash)) return null;
      const cipher = createDecipheriv('aes-256-gcm', wrappingKey(), sealed.iv);
      cipher.setAAD(Buffer.from(`${pool}:${id}`));
      cipher.setAuthTag(sealed.tag);
      const key = Buffer.concat([cipher.update(sealed.ciphertext), cipher.final()]).toString();
      if (!timingSafeEqual(row.hash, digest(key))) throw new Error('Invalid key record');
      return version(id) === versionOf(row.hash) ? key : null;
    },
    metadata(ids) {
      return ids.flatMap(id => {
        const row = read(id);
        return row ? [{ id, createdAt: row.createdAt }] : [];
      });
    },
    version,
    create(id, expectedVersion) { return change(id, expectedVersion, true); },
    revoke(id, expectedVersion) { return change(id, expectedVersion, false); },
  };
}
