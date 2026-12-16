import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { credentials } from './credentials.mjs';

test('encrypted credentials use RFC 6238 codes, preserve passwords and reject stale or partial changes', t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-credentials-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const password = ' a---b! ';
  const lines = 'demo@example.org---' + password + '---' + secret;
  const run = (input, seconds = 59) => credentials(root, input, () => seconds * 1000);
  const add = { action:'import', revision:'', lines };
  assert.throws(() => run({ ...add, lines:lines + '\ninvalid' }), /第 2 行/);
  assert.deepEqual(run({ action:'list' }).rows, []);
  const result = run(add);
  const { revision, rows:[{ id }] } = result;
  assert.deepEqual(result.rows, [{ id, email:'demo@example.org', code:'287082' }]);
  assert.equal(result.expires, 60000);
  assert.equal(run({ action:'list' }, 1111111109).rows[0].code, '081804');
  assert.equal(run({ action:'password', revision, id }).password, password);
  assert.throws(() => run(add), /变化/);
  assert.throws(() => run({ ...add, revision }), /重复/);
  for (const name of ['credentials.key', 'credentials.enc']) {
    assert.equal(statSync(join(root, name)).mode & 0o777, 0o600);
  }
  const encrypted = readFileSync(join(root, 'credentials.enc'));
  for (const value of [secret, password, 'demo@example.org']) assert.equal(encrypted.includes(value), false);
});

test('bulk import accepts pasted separators and wrapped keys without changing password punctuation', t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-import-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const run = input => credentials(root, input, () => 59000);
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const separators = ['——', '—', '---', '----', '--', '－—', ' | ', '｜', '，', ',', ' ', '\t'];
  const password = 'a@b!#---c,d|e';
  const lines = separators.map((sep, i) => {
    const key = i === 0 ? '\r\n' + secret : i === 1 ? secret.slice(0, 16) + '\n' + secret.slice(16) : secret;
    return ['demo-' + i + '@example.org', password, key].join(sep);
  }).join('\r\n\r\n');
  const add = { action:'import', revision:'', lines };
  assert.throws(() => run({ ...add, lines:'demo@example.org two words ' + secret }), /第 1 行.*空格/);
  assert.throws(() => run({ ...add, lines:'demo@example.org——pass——123' }), /第 1 行.*密钥/);
  const { revision, rows } = run(add);
  assert.equal(rows.length, separators.length);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.email, 'demo-' + i + '@example.org');
    assert.equal(row.code, '287082');
    assert.equal(run({ action:'password', revision, id:row.id }).password, password);
  }
});

test('拒绝不对称或超长横线；竖线和单行 JSON 数组能保留密码首尾字符', t => {
  const root = mkdtempSync(join(tmpdir(), 'uma-import-dashes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = input => credentials(root, input, () => 59000);
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const add = lines => run({ action: 'import', revision: '', lines });
  const first = `first@example.org|-p---q-|${secret}`;
  for (const pair of ['----p---', '---p----', '-----p-----', '——p—', '—p——']) {
    assert.throws(() => add(`${first}\nsecond@example.org${pair}${secret}`), /第 2 行.*横线.*JSON/);
  }
  for (const invalid of ['["private"', '[1,2,3]', '["a@b","private"]', '["a@b","private","AA","extra"]']) {
    assert.throws(() => add(`${first}\n${invalid}`), error =>
      /第 2 行.*JSON/.test(error.message) && !error.message.includes('private'));
  }
  assert.deepEqual(run({ action: 'list' }).rows, []);
  const passwords = ['-p---q-', '-p-', ' ---|,\t"\\--- ', '——', '----'];
  const lines = [first, ...passwords.slice(1).map((password, i) =>
    JSON.stringify([`demo${i}@example.org`, password, secret]))];
  const { revision, rows } = add(lines.join('\n'));
  assert.deepEqual(rows.map(({ id }) => run({ action: 'password', revision, id }).password), passwords);
});
