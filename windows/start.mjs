import { writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { createAdminServer } from '../admin/server.mjs';
import { createAdminService } from '../admin/service.mjs';
import { startResident } from '../admin/resident.mjs';
import { createResidentService } from '../runtime/resident.mjs';
import { readAccounts, defaultRoot } from '../pool/account-catalog.mjs';

export function configure(root, ports) {
  if (!ports.length || new Set(ports).size !== ports.length) throw Error('请提供不重复的 HTTP 代理端口');
  const slots = ports.map((text,i) => {
    const port = Number(text);
    if (!/^[1-9]\d{0,4}$/.test(text) || port > 65535 || [1455,18315,18316].includes(port) ||
        (port >= 18400 && port <= 19499)) throw Error('代理端口无效或与本机服务冲突');
    const {locale,timeZone} = Intl.DateTimeFormat().resolvedOptions();
    const {language,region} = new Intl.Locale(locale).maximize();
    return {node:`local-${i+1}`,proxyPort:port,locale:`${language}_${region}.UTF-8`,timezone:timeZone};
  });
  writeFileSync(join(root,'egress.json'), JSON.stringify({allowSharedIp:false,verifyEgress:'enforce',slots},null,2)+'\n',
    {flag:'wx',mode:0o600});
}

export async function startPair(directory, adminPort=18315, gatewayPort=18316) {
  const root = realpathSync(directory);
  const resident = await startResident('--pool', {
    accounts: () => readAccounts(root),
    createService: options => createResidentService({...options,root,gatewayPort}),
  });
  let admin, closing;
  const close = () => closing ??= (async () => {
    try { await admin?.close(); } finally { await resident.close(); }
  })();
  try {
    const port = resident.address().port;
    admin = createAdminServer({root,service:createAdminService({root,gatewayPort:port})});
    admin.server.listen(adminPort,'127.0.0.1');
    await once(admin.server,'listening');
    return {url:admin.entryUrl,port,close};
  } catch (error) { await close(); throw error; }
}

if (import.meta.main) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('需要 Windows x64 版 Node.js');
  const [action,...args] = process.argv.slice(2);
  if (action === 'configure') configure(defaultRoot,args);
  else if (action) throw Error('用法：node windows/start.mjs [configure 代理端口 ...]');
  else {
    const pair = await startPair(defaultRoot);
    console.log(`管理台 ${pair.url}  网关 http://127.0.0.1:${pair.port}/v1  按 Ctrl+C 停止`);
    const stop = () => void pair.close().catch(() => { process.exitCode = 1; });
    process.on('SIGINT',stop);
    process.on('SIGBREAK',stop);
  }
}
