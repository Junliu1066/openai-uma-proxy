"""Reserve private loopback exits until the caller publishes the account catalog."""
import ipaddress
import json
import os
import pathlib
import plistlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import yaml

Path = pathlib.Path
domain = f'gui/{os.getuid()}'
agents = Path.home() / 'Library/LaunchAgents'


class Problem(Exception):
    pass


class ProvisionRequired(Problem):
    pass


def command(*args, timeout=15):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=timeout, check=True).stdout


def replace(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def restore_catalog(path, temporary, original):
    if not path.exists() or path.read_bytes() != temporary:
        raise Problem('出口配置已被修改，临时出口配置未自动恢复，请人工核对')
    replace(path, original)


def observe(port):
    try:
        raw = command('/usr/bin/curl', '-qfsS', '--max-time', '8', '--noproxy', '',
                      '--proxy', f'http://127.0.0.1:{port}', 'https://api.ipify.org')
        ip = ipaddress.IPv4Address(raw.decode().strip())
        if ip.is_global:
            return ip
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return None


def free_port(used):
    for port in range(max(used) + 1, 65536):
        with socket.socket() as sock:
            try:
                sock.bind(('127.0.0.1', port))
                return port
            except OSError:
                continue
    raise Problem('没有可用的本机代理端口')


def stop(label, plist, directory):
    try:
        command('/bin/launchctl', 'bootout', domain + '/' + label)
    except subprocess.SubprocessError:
        raise Problem('新出口未能自动撤销，请检查新增代理服务') from None
    plist.unlink()
    shutil.rmtree(directory)


def launch(binary, root, proxy, port, undo):
    label = f'com.uma.codex-account-egress.{port}'
    directory = root / label
    plist = agents / (label + '.plist')
    directory.mkdir(mode=0o700)
    created = False
    try:
        config = directory / 'config.yaml'
        listener = dict(name=f'codex-{port}', type='http', listen='127.0.0.1',
                        port=port, proxy=proxy['name'])
        data = {'mode':'rule', 'allow-lan':False, 'log-level':'silent',
                'proxies':[proxy], 'listeners':[listener], 'rules':['MATCH,REJECT']}
        config.write_text(yaml.safe_dump(data, allow_unicode=True))
        args = [binary, '-d', str(directory), '-f', str(config)]
        command(*args, '-t')
        with plist.open('xb') as f:
            created = True
            plistlib.dump(dict(Label=label, ProgramArguments=args, RunAtLoad=True,
                               KeepAlive=True, Umask=0o077), f)
        command('/bin/launchctl', 'bootstrap', domain, str(plist))
    except Exception:
        if created:
            plist.unlink()
        shutil.rmtree(directory)
        raise
    undo.callback(stop, label, plist, directory)
    for _ in range(40):
        try:
            pid = command('/usr/sbin/lsof', '-nP', '-t', '-iTCP:' + str(port), '-sTCP:LISTEN').strip()
            job = command('/bin/launchctl', 'print', domain + '/' + label)
            if pid.isdigit() and b'pid = ' + pid in [line.strip() for line in job.splitlines()]:
                return
        except subprocess.SubprocessError:
            pass
        time.sleep(.1)
    raise subprocess.TimeoutExpired('代理启动', 4)


def reserve(root, request, undo):
    settings = json.loads((root / 'auto-egress.json').read_text())
    catalog = root / 'egress.json'
    original = catalog.read_bytes()
    data = json.loads(original)
    slots = data['slots']
    ports = set(request['ports'])
    with ThreadPoolExecutor(max_workers=8) as workers:
        seen = set(workers.map(observe, ports))
    if None in seen:
        raise Problem('已有出口暂时无法核对公网 IP，请稍后重试')
    used = {s['node'] for s in slots if s['proxyPort'] in ports}
    selected = []
    for slot in slots:
        if len(selected) == request['count']:
            break
        if slot['proxyPort'] in ports or slot['node'] in used:
            continue
        ip = observe(slot['proxyPort'])
        if ip and ip not in seen:
            selected.append(slot)
            used.add(slot['node'])
            seen.add(ip)
    if len(selected) < request['count']:
        if request.get('existingOnly'):
            raise ProvisionRequired('没有空闲且可用的独立出口。查询工作区需要临时启动新代理。')
        proxies = yaml.safe_load(Path(settings['source']).read_text())['proxies']
        locales = command('/usr/bin/locale', '-a').decode().splitlines()
        known = {s['node'] for s in slots}
        for region in settings['regions']:
            if region['locale'] not in locales:
                continue
            for proxy in proxies:
                name = proxy['name']
                if name in known or not name.startswith(tuple(region['prefixes'])):
                    continue
                if proxy.get('dialer-proxy') or proxy.get('interface-name'):
                    continue
                port = free_port(ports | {s['proxyPort'] for s in slots} | {settings['firstPort'] - 1})
                with ExitStack() as attempt:
                    try:
                        launch(settings['binary'], root, proxy, port, attempt)
                    except subprocess.SubprocessError:
                        continue
                    ip = observe(port)
                    if not ip or ip in seen:
                        continue
                    undo.callback(attempt.pop_all().close)
                slot = dict(node=name, proxyPort=port, locale=region['locale'], timezone=region['timezone'])
                slots.append(slot)
                selected.append(slot)
                known.add(name)
                seen.add(ip)
                if len(selected) == request['count']:
                    break
            if len(selected) == request['count']:
                break
        if len(selected) != request['count']:
            raise Problem('没有足够的可用独立出口，候选节点不可达、启动失败或公网 IP 重复')
        if catalog.read_bytes() != original:
            raise Problem('出口配置已变化，请重试')
        temporary = json.dumps(data, ensure_ascii=False, indent=2).encode() + b'\n'
        replace(catalog, temporary)
        undo.callback(restore_catalog, catalog, temporary, original)
    return [s['proxyPort'] for s in selected]


def main():
    os.umask(0o077)
    with ExitStack() as undo:
        root = Path(sys.argv[1])
        request = json.loads(sys.stdin.readline())
        ports = reserve(root, request, undo)
        print(json.dumps(dict(ports=ports)), flush=True)
        if sys.stdin.readline() == 'commit\n':
            undo.pop_all()
        elif (root / 'accounts.json').exists():
            # If the parent died just after publishing, keep the registered bindings.
            rows = json.loads((root / 'accounts.json').read_text())
            if any(r['id'] in request['ids'] and r.get('environment', {}).get('proxyPort') in ports for r in rows):
                undo.pop_all()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        result = dict(error=str(error) if isinstance(error, Problem) else
                      '独立出口配置或服务异常，请检查代理程序、节点来源和目录权限')
        if isinstance(error, ProvisionRequired):
            result['code'] = 'provision_required'
        print(json.dumps(result), flush=True)
        sys.exit(1)
