import {token} from './workspace-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { importSub2Account, readAccounts } from './accounts.mjs';

test('Sub2API imports privately, skips concurrent duplicates and preserves the pool on failure', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sub2-import-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const account = { platform: 'openai', type: 'oauth', extra: { email: 'a@example.org' },
    credentials: { access_token: token('one'), refresh_token: 'refresh', chatgpt_account_id: 'one',
      id_token: token('one'), expires_at: 1900000000, proxy_url: 'ignored' } };
  const put = a => importSub2Account(root, a);
  assert.equal((await put({ ...account, credentials: {} })).status, 'failed');
  assert.equal((await put({ ...account, platform: 'other' })).status, 'failed');
  assert.equal((await put(account)).status, 'failed');
  assert.deepEqual(readAccounts(root), []);
  writeFileSync(join(root, 'egress.json'), JSON.stringify({allowSharedIp:false,slots: [
    {node:'local',proxyPort:7897,locale:'en_US.UTF-8',timezone:'UTC'}
  ]}));
  const results = await Promise.all([put(account), put(account)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['imported','skipped']);
  const path = join(root, 'accounts/account-1/auth/codex.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const before = readFileSync(path, 'utf8');
  assert.deepEqual(JSON.parse(before), {type:'codex',account_id:'one',email:'a@example.org',
    plan_type:'team',access_token:token('one'),refresh_token:'refresh',id_token:token('one'),expired:new Date(1900000000000).toISOString()});
  account.credentials.refresh_token = 'changed';
  assert.equal((await put(account)).status, 'skipped');
  account.credentials.chatgpt_account_id = 'two';
  account.credentials.access_token = account.credentials.id_token = token('two','team','other');
  assert.equal((await put(account)).status, 'failed');
  assert.equal(readFileSync(path, 'utf8'), before);
  const rows = readAccounts(root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled, false);
  assert.equal(rows[0].environment.proxyPort, 7897);
  execFileSync('/bin/bash', [fileURLToPath(new URL('../local.sh', import.meta.url)),
    '--pool-account', root, rows[0].id, 'check-authorized']);
});

test('automatic registration refuses to reuse an occupied exit when no candidates remain', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sub2-empty-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const python = process.env.EGRESS_TEST_PYTHON;
  if (!python) return t.skip('Set EGRESS_TEST_PYTHON to a Python interpreter with PyYAML');
  const put = (name, data) => writeFileSync(join(root, name), JSON.stringify(data), { mode: 0o600 });
  put('egress.json', { allowSharedIp: true, slots: [] });
  put('auto-egress.json', { python, source: join(root, 'source.json'), regions: [] });
  put('source.json', { proxies: [] });
  const result = await importSub2Account(root, {platform:'openai',type:'oauth',
    credentials:{access_token:'a',refresh_token:'b',chatgpt_account_id:'c',expires_at:1900000000}});
  assert.equal(result.status, 'failed');
  assert.match(result.message, /没有足够的可用独立出口/);
  assert.deepEqual(readAccounts(root), []);
  assert.deepEqual(JSON.parse(readFileSync(join(root,'egress.json'))).slots, []);
});
