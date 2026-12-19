import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { securePaths } from './private-db.mjs';

// Only keyed hashes and local account aliases enter this store. A response
// retains its original owner even after the chat moves to another account.
export function taskBindings(root) {
  let db, read, write, trim;
  const memory = new Map();
  function open() {
    if (db) return;
    const file = join(resolve(root), 'task-bindings.sqlite');
    securePaths(resolve(root), file);
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const handle = new DatabaseSync(file);
    try {
      handle.exec(`PRAGMA busy_timeout=250; PRAGMA trusted_schema=OFF;
        CREATE TABLE IF NOT EXISTS bindings (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT NOT NULL,
          task TEXT NOT NULL, account TEXT NOT NULL, UNIQUE(kind,key));
        CREATE INDEX IF NOT EXISTS binding_age ON bindings(kind,seq)`);
      handle.exec('BEGIN IMMEDIATE');
      if (!handle.prepare('PRAGMA table_info(bindings)').all().some(column => column.name === 'owner')) {
        handle.exec('ALTER TABLE bindings ADD COLUMN owner TEXT');
      }
      handle.exec('COMMIT');
      read = handle.prepare('SELECT task,account,owner FROM bindings WHERE kind=? AND key=?');
      write = handle.prepare('INSERT OR REPLACE INTO bindings(kind,key,task,account,owner) VALUES (?,?,?,?,?)');
      trim = handle.prepare('DELETE FROM bindings WHERE kind=? AND seq <= (SELECT seq FROM bindings WHERE kind=? ORDER BY seq DESC LIMIT 1 OFFSET 4096)');
      db = handle;
    } catch (error) { handle.close(); throw error; }
  }
  // Only synchronous selection and binding updates run under this lock.
  // Network dispatch starts after COMMIT. Nested puts share the outer transaction.
  function atomic(fn) {
    if (!root) return fn();
    open();
    if (db.isTransaction) return fn();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      if (result?.then) throw new TypeError('任务绑定事务必须同步完成');
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  function save(kind,key,task,account,owner) {
    if (!root) {
      memory.delete(kind+key);
      memory.set(kind+key,{task,account,...(owner !== null && { owner })});
      if (memory.size > 8192) memory.delete(memory.keys().next().value);
    } else atomic(() => {
      write.run(kind,key,task,account,owner);
      trim.run(kind,kind);
    });
  }
  return {
    atomic,
    get(kind,key) {
      if (!key) return;
      if (!root) return memory.get(kind+key);
      open();
      const row = read.get(kind,key);
      if (!row) return;
      const { account, task, owner } = row;
      return { account, task, ...(owner !== null && { owner }) };
    },
    put(kind,key,task,account,owner = null) {
      if (!key) return;
      if (!owner || !account) throw new TypeError('绑定必须具有可核验的账号身份');
      save(kind,key,task,account,owner);
    },
    rememberResponse(key, task, account, owner) {
      if (!key || !account || !owner) return;
      atomic(() => {
        const prior = this.get('response', key);
        if (!prior) save('response', key, task, account, owner);
        else if (prior.owner && (prior.account !== account || prior.owner !== owner || prior.task !== task)) {
          // A colliding ID cannot be used as evidence of either conversation.
          save('response', key, '', '', null);
        }
      });
    },
    markAmbiguousLink(key) {
      if (key) save('link',key,'','',null);
    },
    close() { db?.close(); db = undefined; }
  };
}
