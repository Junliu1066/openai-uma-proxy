import {execFile} from 'node:child_process';
import {statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const app='/Applications/UMA Studio.app';
const probe=fileURLToPath(new URL('./uma-check.mjs',import.meta.url));
let signature, status, pending=false, next=0;

// The management page already polls state. Only run the isolated probe on
// first use or after the installed application changes. Never block routing.
export function umaStatus() {
  if (process.platform!=='darwin') return [];
  if (!pending && Date.now()>=next) {
    next=Date.now()+60000;
    try {
      const file=statSync(app+'/Contents/Resources/app.asar');
      const current=[file.ino,file.size,file.mtimeMs].join('/');
      if (signature!==current) {
        signature=current;
        pending=true;
        status={action:'uma-compat',at:new Date().toISOString(),outcome:'checking'};
        execFile(process.execPath,[probe,app],{timeout:40000,maxBuffer:65536,
          env:{PATH:'/usr/bin:/bin',HOME:process.env.HOME,TMPDIR:process.env.TMPDIR}},(error,stdout)=>{
          const version=/^UMA ([a-zA-Z0-9.+-]{1,64})$/m.exec(stdout)?.[1];
          status={action:'uma-compat',at:new Date().toISOString(),version,outcome:error||!version?'review':'ok'};
          pending=false;
        });
      }
    } catch {
      signature=undefined;
      status={action:'uma-compat',at:new Date().toISOString(),outcome:'review'};
    }
  }
  return status?[status]:[];
}
