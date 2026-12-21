import { privateAccess } from './private-access.mjs';
import { constants, openSync, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

// A failed commit deliberately leaves the write lock in place. No automatic lock
// stealing: another process/restart must not treat an unrecorded failure as healthy.
export const healthStore = root => privateStore(root, 'routing-health', 'faults.json');
export const policyStore = root => privateStore(root, 'routing-policy', 'budget.json');
export const recoveryStore = root => privateStore(root, 'routing-recovery', 'budget.json');
export const tagStore = root => privateStore(root, 'routing-tags', 'daily.json');
export const quotaStore = root => privateStore(root, 'routing-quota', 'availability.json');
export const quotaRetryStore = root => privateStore(root, 'routing-quota-retry', 'deadlines.json');
export const teamFastStore = root => privateStore(root, 'team-fast', 'accounts.json');
export const teamBenchmarkStore = root => privateStore(root, 'team-benchmark', 'progress.json');
function privateStore(root, namespace, filename) {
  const dir = join(root, namespace);
  const state = join(dir, filename);
  const lock = join(dir, 'write.lock');
  const limit = 2 * 1024 * 1024;
  function privateDir(path) {
    const st = lstatSync(path);
    if (!st.isDirectory() || !privateAccess(path,st,0o700,0o7777)) throw Error('unsafe health directory');
  }
  function syncDir(path) {
    if (process.platform === 'win32') return; // Node cannot fsync Windows directories; files are flushed before rename.
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  function save(rows) {
    const bytes = JSON.stringify({ version: 1, rows });
    if (Buffer.byteLength(bytes) > limit) throw Error('health capacity exceeded');
    const temp = join(dir, randomUUID() + '.tmp');
    const fd = openSync(temp, 'wx', 0o600);
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, state);
    syncDir(dir);
  }
  let initialized = false;
  function prepare() {
    privateDir(root);
    if (!initialized && !lstatSync(dir, { throwIfNoEntry: false })) {
      // Publish only a fully initialized directory. A competing initializer can win.
      const tmp = join(root, namespace + '-' + randomUUID());
      mkdirSync(tmp, { mode: 0o700 });
      const fd = openSync(join(tmp, filename), 'wx', 0o600);
      try { writeFileSync(fd, '{"version":1,"rows":[]}'); fsyncSync(fd); } finally { closeSync(fd); }
      syncDir(tmp);
      try { renameSync(tmp, dir); } catch (e) { if (!['EEXIST','ENOTEMPTY'].includes(e.code)) throw e; }
      syncDir(root);
    }
    privateDir(dir);
    initialized = true;
  }
  function read() {
    const fd = openSync(state, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || !privateAccess(state,st,0o600,0o7777) || st.nlink !== 1 || st.size > limit) throw Error('unsafe health state');
      const data = JSON.parse(readFileSync(fd, 'utf8'));
      if (data?.version !== 1 || !Array.isArray(data.rows)) throw Error('invalid health state');
      return data.rows;
    } finally { closeSync(fd); }
  }
  const poison = join(dir, 'needs-repair');
  const blocked = () => { if (lstatSync(poison, { throwIfNoEntry: false })) throw Error('state needs repair'); };
  const pause = new Int32Array(new SharedArrayBuffer(4));
  function takeLock() {
    const deadline = performance.now() + 250;
    for (;;) {
      try { mkdirSync(lock, { mode: 0o700 }); return; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (performance.now() >= deadline) {
          // An uncommitted failure cannot be silently lost in another writer's snapshot.
          try { mkdirSync(poison, { mode: 0o700 }); syncDir(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
          throw Error('state write timed out');
        }
        Atomics.wait(pause, 0, 0, 5);
      }
    }
  }
  return {
    read({ create = true } = {}) {
      if (!create) {
        privateDir(root);
        if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
      }
      prepare(); blocked();
      if (lstatSync(lock, { throwIfNoEntry: false })) throw Object.assign(Error('state busy'), { code: 'STATE_BUSY' });
      return read();
    },
    change(fn) {
      prepare(); blocked(); takeLock(); syncDir(dir);
      const rows = fn(read());
      save(rows); rmdirSync(lock); syncDir(dir);
    },
  };
}
