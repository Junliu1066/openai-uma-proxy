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



def config_for(root, port):
    """定位端口所在的监听配置：优先端口独立代理，其次多条监听共用的配置。"""
    own = root / f'com.uma.codex-account-egress.{port}' / 'config.yaml'
    if own.exists():
        return own, f'com.uma.codex-account-egress.{port}'
    shared = Path.home() / 'Library/Application Support/UMA-Codex-Account-Egress/config.yaml'
    if shared.exists():
        data = yaml.safe_load(shared.read_text())
        if any(listener.get('port') == port for listener in data.get('listeners') or []):
            return shared, 'com.uma.codex-account-egress'
    raise Problem(f'找不到端口 {port} 的出口监听配置')


def stable(port, samples):
    """临时监听上连测几次：只允许极少的手握失败，才认为这个节点可用。"""
    ok = sum(1 for _ in range(samples) if observe(port))
    return ok >= max(1, samples - 1)


def build(data, port, proxy):
    """在内存里生成改挂后的配置；端口监听必须恰好一条。"""
    proxies = [p for p in data.get('proxies') or [] if p.get('name') != proxy['name']]
    proxies.append(proxy)
    data['proxies'] = proxies
    hit = 0
    for listener in data.get('listeners') or []:
        if listener.get('port') == port:
            listener['proxy'] = proxy['name']
            hit += 1
    if hit != 1:
        raise Problem(f'端口 {port} 的监听条目不唯一，未修改出口配置')
    return data


def swap(binary, path, port, proxy):
    """先校验新配置，再原子替换；校验不过就什么都不动。"""
    original = path.read_bytes()
    data = build(yaml.safe_load(original), port, proxy)
    pending = path.parent / f'.{path.name}.pending'
    replace(pending, yaml.safe_dump(data, allow_unicode=True, sort_keys=False).encode())
    try:
        command(binary, '-d', str(path.parent), '-f', str(pending), '-t')
    finally:
        pending.unlink(missing_ok=True)
    replace(path, yaml.safe_dump(data, allow_unicode=True, sort_keys=False).encode())
    return original


def restart(binary, path, label, port, original):
    """重启对应出口服务；起不来就把配置回滚，不留半改状态。"""
    try:
        command('/bin/launchctl', 'print', domain + '/' + label)
    except subprocess.SubprocessError:
        replace(path, original)
        raise Problem(f'出口服务 {label} 未在运行，已恢复原配置') from None
    try:
        command('/bin/launchctl', 'kickstart', '-k', domain + '/' + label)
    except subprocess.SubprocessError:
        replace(path, original)
        raise Problem('出口服务未能重启，已恢复原配置') from None
    for _ in range(80):
        try:
            pid = command('/usr/sbin/lsof', '-nP', '-t', '-iTCP:' + str(port), '-sTCP:LISTEN').strip()
            if pid.isdigit():
                return
        except subprocess.SubprocessError:
            pass
        time.sleep(.1)
    replace(path, original)
    try:
        command('/bin/launchctl', 'kickstart', '-k', domain + '/' + label)
    except subprocess.SubprocessError:
        raise Problem('改挂失败已恢复原配置，但出口服务未能重新启动，请人工核对') from None
    raise Problem('改挂后出口没有重新监听，已恢复原配置')


def repoint(root, request):
    """把一个已有端口的出口换到公网 IP 未被占用、且实测可用的节点。"""
    settings = json.loads((root / 'auto-egress.json').read_text())
    port = int(request['port'])
    used_ips = {str(row) for row in request.get('usedIps') or ()}
    used_nodes = set(request.get('usedNodes') or ())
    prefixes = tuple(request.get('prefixes') or ())
    samples = int(request.get('samples') or 4)
    most = int(request.get('maxCandidates') or 8)
    proxies = yaml.safe_load(Path(settings['source']).read_text())['proxies']
    path, label = config_for(root, port)
    candidates = [p for p in proxies if p['name'] not in used_nodes
                  and not p.get('dialer-proxy') and not p.get('interface-name')]
    primary = [p for p in candidates if prefixes and str(p['name']).startswith(prefixes)]
    fallback = [p for p in candidates if p not in primary]
    # 同地区候选优先，但必须留尾部名额：某地区全军覆没时还能试别的地区。
    ordered = primary[:most] + fallback[:2]
    # 观测结果统一成文本：JSON 边界上另一侧比对的是字符串，伪装成集合的元素永远对不上。
    # 逐个候选记下失败原因，否则"没有可用节点"这种笼统结论没法排障。
    why = []
    for proxy in ordered[:most]:
        probe_port = free_port({port})
        ip = ''
        with ExitStack() as attempt:
            try:
                launch(settings['binary'], root, proxy, probe_port, attempt)
            except (subprocess.SubprocessError, OSError, Problem) as error:
                why.append(f'{proxy["name"]} 探针起不来（{type(error).__name__}）')
                continue
            observed = observe(probe_port)
            ip = str(observed) if observed else ''
            usable = bool(ip) and ip not in used_ips and stable(probe_port, samples)
        if not usable:
            if not ip:
                why.append(f'{proxy["name"]} 出口不可达')
            elif ip in used_ips:
                why.append(f'{proxy["name"]} 出口 {ip} 已被其它账号占用')
            else:
                why.append(f'{proxy["name"]} 出口 {ip} 连续探测不稳定')
            continue
        original = swap(settings['binary'], path, port, proxy)
        restart(settings['binary'], path, label, port, original)
        return dict(node=proxy['name'], ip=ip)
    raise Problem('没有找到公网 IP 未被占用且实测可用的节点：' + '；'.join(why[:3]))


def main():
    os.umask(0o077)
    root = Path(sys.argv[1])
    request = json.loads(sys.stdin.readline())
    if request.get('op') == 'repoint':
        print(json.dumps(repoint(root, request)), flush=True)
        return
    with ExitStack() as undo:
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
