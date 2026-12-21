import { spawn } from 'node:child_process';
import { join } from 'node:path';

// Never interpolate a callback or authorization URL into shell source or argv.
export async function openWindowsDefault(url) {
  const target = URL.parse(url);
  if (target?.origin !== 'https://auth.openai.com' || target.pathname !== '/oauth/authorize' ||
      target.username || target.password || target.hash || process.platform !== 'win32') return false;
  return new Promise(resolve => {
    const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(ps, ['-NoProfile','-NonInteractive','-Command',
      "$ErrorActionPreference='Stop'; Start-Process -FilePath ([Console]::In.ReadToEnd())"],
    {stdio:['pipe','ignore','ignore'],windowsHide:true,timeout:15000});
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
    child.stdin.on('error', () => resolve(false));
    child.stdin.end(target.href);
  });
}

// Launch Services resolves HTTPS without navigating. Pass the URL over stdin, not the clipboard.
const script = `ObjC.import('AppKit');
const appURL = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString('https://example.invalid'));
const id = ObjC.unwrap($.NSBundle.bundleWithURL(appURL).bundleIdentifier);
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const url = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
const app = Application(id);
if (id === 'com.apple.Safari') {
  app.activate();
  const proc = Application('System Events').applicationProcesses.byName('Safari');
  const names = ['New Private Window','新建无痕浏览窗口','新增私密視窗','新建私人浏览窗口'];
  const before = app.windows.id();
  let selected = false;
  for (const top of proc.menuBars[0].menuBarItems()) {
    const menu = top.menus[0]; if (!menu.exists()) continue;
    for (const name of names) { const item = menu.menuItems.byName(name); if (item.exists() && item.enabled()) {item.click(); selected = true; break;} }
    if (selected) break;
  }
  if (!selected) throw Error('private command unavailable');
  let target;
  for (let i=0;i<30;i++) { const wins=app.windows(); if(wins.length && !before.includes(wins[0].id())) {target=wins[0];break;} delay(0.1); }
  if (!target) throw Error('no new window');
  target.currentTab.url=url;
} else if (['com.google.Chrome','com.microsoft.edgemac','com.brave.Browser'].includes(id)) {
  const win = app.Window({mode:'incognito'}); app.windows.push(win);
  if (win.mode() !== 'incognito') throw Error('not private');
  win.activeTab.url=url; app.activate();
} else { throw Error('unsupported browser'); }`;

export function openDefaultPrivate(url, _port, signal) {
  const ready = new Promise(resolve => {
    if (signal.aborted) return resolve(false);
    const child = spawn('/usr/bin/osascript', ['-l','JavaScript','-e',script], {stdio:['pipe','ignore','ignore'],signal,timeout:15000});
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
    child.stdin.on('error', () => resolve(false));
    child.stdin.end(url);
  });
  return {ready,closed:ready.then(() => undefined)};
}
