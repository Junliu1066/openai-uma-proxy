import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,linkSync,lstatSync,unlinkSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { privateAccess } from '../pool/private-access.mjs';
import {spawnSync} from 'node:child_process';

test('Windows rejects an outside path, replaced file and second link but accepts the original', t => {
  const dir=mkdtempSync(join(tmpdir(),'win-access-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'a'), copy=join(dir,'b');
  writeFileSync(file,'test');
  const stat=lstatSync(file,{bigint:true});
  const safe=(root=dir)=>privateAccess(file,stat,0o600,0o7777,'win32',root);
  assert.ok(safe()); assert.equal(safe(dir+'-another'),false);
  linkSync(file,copy); assert.equal(safe(),false); unlinkSync(copy);
  renameSync(file,copy); writeFileSync(file,'new'); assert.equal(safe(),false);
});

test('first issue and rotation read a single-link vault and reject foreign hard links', t => {
  const base=mkdtempSync(join(tmpdir(),'win-vault-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const result=spawnSync(process.execPath,['--input-type=module','-e',`
    import {keyStore} from './runtime/keys.mjs';
    import {ensureWindowsRoot} from './pool/private-fs.mjs';
    import {linkSync} from 'node:fs';
    import {join} from 'node:path';
    import assert from 'node:assert/strict';
    const root=ensureWindowsRoot();
    if(process.platform!=='win32') Object.defineProperty(process,'platform',{value:'win32'});
    const store=keyStore(root,{pool:true});
    const first=store.create('pool',null);
    assert.ok(store.reveal('pool')===first.key);
    const next=store.create('pool',first.version);
    assert.equal(store.authorize(first.key),undefined);
    assert.ok(store.reveal('pool')===next.key);
    linkSync(join(root,'.admin-key-vault'),join(root,'other'));
    assert.throws(()=>store.reveal('pool'));
  `],{cwd:new URL('../',import.meta.url),env:{...process.env,LOCALAPPDATA:base},encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});
