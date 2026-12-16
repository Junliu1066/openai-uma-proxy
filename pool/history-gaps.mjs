import { join } from 'node:path';
import { lstatSync } from 'node:fs';
import { securePaths } from './private-db.mjs';
import { initializeQuota } from './quota-cycles.mjs';

// The history worker may be unable to open the main database. Persist only
// identity-scoped time intervals in a separate private, transactional journal.
// No prompts, model responses, account keys or token values are written here.
export function gapJournal(root, DatabaseSync) {
  const file = join(root, 'history-gaps.sqlite');
  function open() {
    securePaths(root, file);
    const ledger = new DatabaseSync(file);
    try {
      ledger.exec(`PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS gaps(account TEXT NOT NULL,owner TEXT NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,
          PRIMARY KEY(account,owner,start,end)) WITHOUT ROWID`);
      return ledger;
    } catch (error) { ledger.close(); throw error; }
  }
  function save(pending) {
    if (!pending.size) return;
    const ledger = open();
    try {
      ledger.exec('BEGIN IMMEDIATE');
      const insert = ledger.prepare('INSERT OR IGNORE INTO gaps VALUES(?,?,?,?)');
      for (const gap of pending.values()) insert.run(...gap);
      ledger.exec('COMMIT');
      pending.clear();
    } finally { ledger.close(); }
  }
  function recover(db) {
    if (!lstatSync(file, {throwIfNoEntry:false})) return;
    const ledger = open();
    try {
      ledger.exec('BEGIN IMMEDIATE');
      if (ledger.prepare('SELECT 1 FROM gaps LIMIT 1').get()) {
        initializeQuota(db);
        db.exec('BEGIN IMMEDIATE');
        try {
          const insert = db.prepare('INSERT OR IGNORE INTO quota_identity_gaps VALUES(?,?,?,?)');
          for (const g of ledger.prepare('SELECT account,owner,start,end FROM gaps').iterate()) {
            insert.run(g.account,g.owner,g.start,g.end);
          }
          db.exec('COMMIT');
        } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
        // Delete only after a durable main commit. A crash can duplicate, never erase, evidence.
        ledger.exec('DELETE FROM gaps');
      }
      ledger.exec('COMMIT');
    } finally { ledger.close(); }
  }
  return {save, recover};
}
