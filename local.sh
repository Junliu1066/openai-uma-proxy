#!/bin/bash
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
archive="$root/.build/CLIProxyAPI_8.1.16_darwin_aarch64.tar.gz"
state="$root/.state"
clash_proxy='http://127.0.0.1:7897'
digest=2e53cc6104a5d1c19c1bcd18819261732d3c8594161d29a9260a5d13cffc4fa6
fail() { printf '%s\n' "$*" >&2; exit 1; }

private() { [[ ! -L "$1" && -O "$1" && $(stat -f %Lp "$1") == "$2" ]]; }
make_key() { /usr/bin/openssl rand -hex 32 > "$1"; }
check_key() { [[ -f "$1" ]] && private "$1" 600 && [[ $(<"$1") =~ ^[a-f0-9]{64}$ ]]; }

new_runtime() {
  temp=$(mktemp -d /private/tmp/uma-codex.XXXXXXXX)
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

# Take one named lock directory and record it in the variable named by $2, so
# cleanup releases exactly the locks this invocation acquired.
take_lock() {
  local dir=$1 slot=$2
  # A stale directory can still guard an orphaned CLI child. Only its owner cleans up automatically.
  mkdir -m 700 "$dir" 2>/dev/null || return 1
  printf -v "$slot" '%s' "$dir"
  printf '%s\n' "$$" > "$dir/pid"
  return 0
}

cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; fi
  # Only remove the exact private mktemp directory made by this invocation.
  if [[ "$temp" =~ ^/private/tmp/uma-codex\.[A-Za-z0-9]{8}$ && -d "$temp" ]] && private "$temp" 700; then
    [[ $(cd -- "$temp" && pwd -P) == "$temp" ]] && /bin/rm -rf -- "$temp"
  fi
  if [[ -n "$instance_lock" ]]; then rm -f -- "$instance_lock/pid"; rmdir -- "$instance_lock"; fi
  if [[ -n "$login_lock" ]]; then rm -f -- "$login_lock/pid"; rmdir -- "$login_lock"; fi
  if [[ "$init_pending" == yes && -d "$state" && $(cd -- "$state" && pwd -P) == "$state" ]] && private "$state" 700; then
    if [[ -f "$state/client.key" ]] && private "$state/client.key" 600; then /bin/rm -- "$state/client.key"; fi
    rmdir -- "$state/auth" 2>/dev/null || :
    rmdir -- "$state/home" 2>/dev/null || :
    rmdir -- "$state" 2>/dev/null || :
  fi
}

prepare() {
  [[ $(uname -sm) == 'Darwin arm64' ]] || fail '此发布包仅适用于 Apple Silicon Mac。'
  [[ -f "$archive" ]] || fail '缺少 CLIProxyAPI 发布包；请按 README 下载固定版本。'
  /bin/cp -- "$archive" "$temp/release.tar.gz"
  printf '%s  %s\n' "$digest" "$temp/release.tar.gz" | /usr/bin/shasum -a 256 -c --status || fail '发布包 SHA-256 不匹配，未执行。'
  /usr/bin/tar -xOf "$temp/release.tar.gz" cli-proxy-api > "$temp/cli-proxy-api"
  chmod 700 "$temp/cli-proxy-api"
}

prepare_runtime() {
  local patched_digest patch_digest
  if [[ $1 == login || $1 == login-manual ]]; then
    [[ -f "$root/.build/diagnostics.sha256" && -x "$root/.build/cli-proxy-api-diagnostics" ]] || fail '缺少本地诊断版；请先运行 build-diagnostics.sh。'
    /bin/cp "$root/.build/cli-proxy-api-diagnostics" "$temp/cli-proxy-api"
    patched_digest=$(<"$root/.build/diagnostics.sha256")
    [[ "$patched_digest" =~ ^[0-9a-f]{64}$ ]] || fail '诊断版摘要无效。'
    printf '%s  %s\n' "$patched_digest" "$temp/cli-proxy-api" | /usr/bin/shasum -a 256 -c --status || fail '诊断版摘要不匹配，未启动。'
  elif [[ "$scoped" == yes ]]; then
    [[ -f "$root/.build/cache-proxy" && -x "$root/.build/cache-proxy" &&
         -f "$root/.build/cache-proxy.sha256" && -r "$root/.build/cache-proxy.sha256" ]] ||
        fail '工作区校验需要可执行的工作区代理及其摘要；请先运行 build-cache-proxy.sh。'
    /bin/cp "$root/.build/cache-proxy" "$temp/cli-proxy-api"
    patched_digest=$(<"$root/.build/cache-proxy.sha256")
    [[ "$patched_digest" =~ ^[0-9a-f]{64}$ ]] || fail '工作区代理摘要无效。'
    printf '%s  %s\n' "$patched_digest" "$temp/cli-proxy-api" | /usr/bin/shasum -a 256 -c --status || fail '工作区代理摘要不匹配。'
    [[ -f "$root/cache-upstream.patch" && -f "$root/.build/cache-proxy.inputs" ]] ||
      fail '缺少工作区代理构建记录或补丁，请恢复源码并运行 build-cache-proxy.sh。'
    patch_digest=$(/usr/bin/shasum -a 256 < "$root/cache-upstream.patch")
    [[ $(<"$root/.build/cache-proxy.inputs") == "$patched_digest ${patch_digest%% *}" ]] ||
      fail '工作区代理与当前补丁不匹配，请运行 build-cache-proxy.sh。'
  else
    prepare
  fi
}

configure() {
  local state_dir=$1 port=$2 auth_dir=${3:-"$1/auth"} node_bin
  check_key "$state_dir/client.key" || fail '本地 Key 无效或文件权限不正确。'
  node_bin=$(command -v node) || fail '未找到 Node.js。'
  # CLIProxyAPI 8.1.16 embedded catalogs plus the GPT-6.3 Astra entries from
  # router-for-me/models@b30df53b3983d148b88c6cd3e35437ba1f5ea1ee.
  local catalog="$root/catalogs/models.json" codex_catalog="$root/catalogs/codex_client_models.json"
  [[ -f "$catalog" && -r "$catalog" && -f "$codex_catalog" && -r "$codex_catalog" ]] || fail '缺少随项目提供的反代模型目录。'
  /usr/bin/env -i PATH=/usr/bin:/bin HOME="${HOME:?}" "$node_bin" - "$auth_dir" "$port" "$clash_proxy" "$catalog" "$codex_catalog" 3< "$state_dir/client.key" > "$temp/config.yaml" <<'JS'
const fs = require('node:fs');
const [authDir, port, proxyURL, catalog, codexCatalog] = process.argv.slice(2);
const key = fs.readFileSync(3, 'utf8').trim();
process.stdout.write(JSON.stringify({
  'config-version': 8,
  models: {catalog, 'codex-catalog': codexCatalog},
  server: {host: '127.0.0.1', port: Number(port), discovery: {enabled: false}, 'kv-store': {disabled: true}},
  management: {'allow-remote': false, 'secret-key': '', 'disable-control-panel': true},
  access: {'api-keys': [key]},
  requests: {'proxy-url': proxyURL, 'passthrough-headers': true},
  routing: {retry: {'request-retry': 0, 'max-retry-credentials': 1, 'max-retry-interval': 0}},
  upstream: {codex: {'disable-codex-cloaking': true, 'stream-bootstrap-buffering': false}},
  oauth: {'auth-dir': authDir},
  multimedia: {'disable-image-generation': 'passthrough'},
  observability: {logs: {debug: false, 'logging-to-file': false, 'request-log': false, 'error-logs-max-files': 0}},
  plugins: {enabled: false}
}, null, 2) + '\n');
JS
  [[ -s "$temp/config.yaml" ]] && private "$temp/config.yaml" 600 || fail '未生成有效的私有配置。'
}

run() {
  cd -- "$temp"
  local -a environment=(PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME="${instance_home:?}")
  if [[ -n "$selected_workspace" ]]; then
    environment+=(UMA_SELECTED_WORKSPACE="$selected_workspace" UMA_SELECTED_PLAN="$selected_plan" UMA_WORKSPACE_BLOCK="$state/workspace-blocked")
  fi
  if [[ -n "$instance_locale" ]]; then
    environment+=(LANG="$instance_locale" LC_ALL="$instance_locale" TZ="$instance_timezone")
  fi
  exec /usr/bin/env -i "${environment[@]}" "$temp/cli-proxy-api" --config "$temp/config.yaml" "$@"
}

check_auth() {
  local want=$1 record
  local -a records
  shopt -s nullglob dotglob
  records=("$state/auth/"*.json)
  local entry
  for entry in "$state/auth/"*; do
    case "$entry" in
      *.json) ;;
      *.json.lock) [[ -f "$entry" && -f "${entry%.lock}" ]] && private "$entry" 600 || fail '认证锁不安全或缺少对应凭证。' ;;
      */.codex-refresh) [[ -d "$entry" ]] && private "$entry" 700 || fail '授权刷新目录不安全。' ;;
      # The pinned CLI writes its own log directory next to the credential.
      */logs) [[ -d "$entry" && ! -L "$entry" ]] || fail '日志条目不是普通目录。' ;;
      *) fail '认证目录含未知条目；未更改任何文件。' ;;
    esac
  done
  shopt -u dotglob
  if [[ $want == 1 && ${#records[@]} == 0 ]]; then fail '未保存 Codex OAuth 凭证。请先完成 login 或 login-device；此时不要运行 serve。'; fi
  [[ ${#records[@]} == "$want" ]] || fail '发现已有或多个认证记录；不会自动选择或覆盖。'
  if [[ "$want" == 1 ]]; then
    record=${records[0]}
    [[ "$record" == *.json && -f "$record" ]] && private "$record" 600 || fail '认证文件须是当前用户拥有的 600 权限普通 JSON 文件。'
    local status=0
    node - "$record" "$account_proxy" <<'JS' || status=$?
const fs = require('node:fs');
try {
  const record = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const proxy = process.argv[3];
  if (record.type !== 'codex' || typeof record.refresh_token !== 'string' || !record.refresh_token) process.exitCode = 1;
  else if (proxy && typeof record.proxy_url === 'string' && record.proxy_url.trim() && record.proxy_url.trim() !== proxy) process.exitCode = 2;
} catch { process.exitCode = 1; }
JS
    [[ $status != 2 ]] || fail 'OAuth 凭证含与账号绑定冲突的代理配置。'
    [[ $status == 0 ]] || fail '该文件不是 Codex OAuth 记录。'
  fi
}

verify_login() (
  new_runtime
  instance_home="$temp"
  prepare_runtime login
  (run --help) > "$temp/help" 2>&1
  for flag in codex-login codex-device-login no-browser; do
    /usr/bin/grep -q -- "-$flag" "$temp/help" || fail "此版本缺少 $flag 参数。"
  done
  printf '%s\n' '授权程序摘要及登录参数通过，未登录真实账号。'
)

verify_service() (
  scoped=$1
  new_runtime
  instance_home="$temp"
  prepare_runtime serve
  local key status='' port=18317 url listeners i route
  local fixture="$temp/fixture"
  mkdir -m 700 "$fixture" "$fixture/auth"
  make_key "$fixture/client.key"
  (
    state="$fixture"
    check_auth 0
    if (check_auth 1) 2>/dev/null; then fail '空目录被错误接受。'; fi
    (umask 077; printf '%s\n' '{"type":"codex","refresh_token":"offline-fixture"}' > "$state/auth/test.json"; : > "$state/auth/test.json.lock")
    check_auth 1
    : > "$state/auth/second.json"
    if (check_auth 1) 2>/dev/null; then fail '多个凭证被错误接受。'; fi
  )
  # Never start the real binary with fixture credentials.
  fixture="$temp/empty"
  mkdir -m 700 "$fixture" "$fixture/auth"
  make_key "$fixture/client.key"
  configure "$fixture" "$port"
  node - "$temp/config.yaml" "$clash_proxy" <<'JS'
const config = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
if (config.requests['proxy-url'] !== process.argv[3] || config.server.host !== '127.0.0.1' ||
    config.requests['passthrough-headers'] !== true || config.oauth.providers?.codex?.['header-defaults']?.['user-agent'] ||
    config.upstream.codex['disable-codex-cloaking'] !== true) process.exit(1);
JS
  private "$fixture/auth" 700
  key=$(<"$fixture/client.key")
  run --local-model > "$temp/start.log" 2>&1 &
  pid=$!
  url="http://127.0.0.1:$port"
  request() { /usr/bin/curl -q -sS --noproxy '*' --max-time 2 -o /dev/null -w '%{http_code}' "$@"; }
  authed() { printf 'header = "Authorization: Bearer %s"\n' "$key" | request -K - "$@"; }
  for ((i=0; i<50; i++)); do
    kill -0 "$pid" 2>/dev/null || fail '测试实例未能启动；请检查端口 18317 是否已占用。'
    if status=$(request "$url/v1/models" 2>/dev/null); then break; fi
    sleep 0.1
  done
  listeners=$(/usr/sbin/lsof -nP -a -p "$pid" -iTCP -sTCP:LISTEN -Fn | awk '/^n/ {print substr($0,2)}')
  [[ "$listeners" == "127.0.0.1:$port" ]] || fail '测试实例不是仅监听预期回环地址。'
  [[ "$status" == 401 ]] || fail "缺少密钥应返回 401，实际 $status。"
  status=$(request -H 'Authorization: Bearer invalid-test-key' "$url/v1/models")
  [[ "$status" == 401 || "$status" == 403 ]] || fail "错误密钥未被拒绝，实际 $status。"
  [[ $(authed "$url/v1/models") == 200 ]] || fail '正确密钥未能读取模型列表。'
  for route in /v0/management/config /v8/management/config /management.html; do
    [[ $(request "$url$route") == 404 && $(authed "$url$route") == 404 ]] || fail "管理面未关闭：$route。"
  done
  printf '%s\n' "$2通过，已检查程序摘要、私有文件权限、回环监听、客户端鉴权和管理面关闭。未发送推理请求。"
)

pid='' temp='' init_pending=no selected_workspace=''
instance_lock='' login_lock=''
instance_home=${HOME:?}
instance_locale='' instance_timezone='' account_proxy=''
staging=''
pool_root=''
port=8317
scoped=no
if [[ ${1:-} == --pool-account ]]; then
  [[ $# == 4 && $2 == /* && $3 =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || fail '账号运行作用域无效。'
  scope=$(node "$root/pool/accounts.mjs" --scope-environment "$2" "$3" "$4") || exit 1
  IFS=' ' read -r port account_proxy instance_locale instance_timezone <<< "$scope"
  [[ "$port" =~ ^(18[4-9][0-9]{2}|19[0-4][0-9]{2})$ ]] || fail '账号端口不在保留范围。'
  state="$2/accounts/$3"
  pool_root=$2
  account_id=$3
  # Each account runs with its own HOME so no user-level cache or config is shared.
  instance_home="$state/home"
  scoped=yes
  shift 3
fi
case ${1:-} in
  init)
    new_runtime
    mkdir -m 700 "$state" || fail '私有目录已存在，未覆盖。'
    init_pending=yes
    mkdir -m 700 "$state/auth"
    mkdir -m 700 "$state/home"
    make_key "$state/client.key"
    check_key "$state/client.key" || fail '生成本地 Key 失败。'
    init_pending=no
    ;;
  login|login-manual|login-device|reauthorize|serve|serve-test|check-authorized)
    [[ $1 != reauthorize || "$scoped" == yes ]] || fail '重新授权需要指定账号。'
    [[ $1 != serve-test || "$scoped" == yes ]] || fail '临时评测需要指定账号。'
    [[ $1 != check-authorized || "$scoped" == yes ]] || fail '授权记录检查仅用于显式账号池作用域。'
    [[ -d "$state" && -d "$state/auth" ]] && private "$state" 700 && private "$state/auth" 700 || fail '请先完成 init；目录须由当前用户拥有且权限为 700。'
    if [[ $1 == check-authorized ]]; then
      check_key "$state/client.key" || fail '本地 Key 无效或文件权限不正确。'
      check_auth 1
      node "$root/pool/workspace-identity.mjs" check "$state" >/dev/null
      exit 0
    fi
    if [[ $1 == reauthorize ]]; then
      # The console owns this lock until identity verification and atomic replacement finish.
      staging="$state/lock/reauthorize"
      for dir in "$state/lock" "$staging" "$staging/auth" "$staging/home"; do
        [[ -d "$dir" ]] && private "$dir" 700 || fail '重新授权临时目录不可用。'
      done
      instance_home="$staging/home"
    elif [[ "$scoped" == yes && ! -d "$state/home" ]]; then
      # Accounts initialized by an older version gain their private HOME here.
      mkdir -m 700 "$state/home" || fail '无法创建账号私有 HOME 目录。'
    fi
    [[ "$scoped" != yes ]] || private "$instance_home" 700 || fail '账号 HOME 须由当前用户拥有、权限为 700，且不能是符号链接。'
    new_runtime
    if [[ $1 != reauthorize ]]; then
      take_lock "$state/lock" instance_lock || fail '另一个实例正在运行，或上次异常退出留下锁。'
    fi
    if [[ "$scoped" == yes ]]; then
      # With the instance lock held, synchronize with any bind already writing.
      scope=$(node "$root/pool/accounts.mjs" --scope-runtime "$pool_root" "$account_id" "$1") || exit 1
      IFS=' ' read -r port account_proxy instance_locale instance_timezone <<< "$scope"
      [[ -n "$account_proxy" && -n "$instance_locale" && -n "$instance_timezone" ]] || fail '账号缺少出口、语言或时区绑定，未启动。'
      clash_proxy=$account_proxy
    fi
    if [[ "$scoped" == yes && ( $1 == login || $1 == login-manual || $1 == login-device || $1 == reauthorize ) ]]; then
      # The OAuth callback uses one fixed localhost port, so only one account may
      # authorize at a time even when separate processes start the logins.
      take_lock "$pool_root/.oauth-login.lock" login_lock || fail '另一个账号正在授权；OAuth 回调端口同一时间只能由一个账号使用。'
    fi
    if [[ $1 == reauthorize ]]; then
      check_auth 1
      configure "$state" "$port" "$staging/auth"
      state="$staging"
      set -- login-manual
    elif [[ "$scoped" == yes && $1 == login-manual ]]; then
      check_auth 0
      mkdir -m 700 "$temp/login-auth"
      configure "$state" "$port" "$temp/login-auth"
    else
      configure "$state" "$port"
    fi
    if [[ $1 == serve || $1 == serve-test ]]; then
      check_auth 1
      if [[ "$scoped" == yes ]]; then
        identity=$(node "$root/pool/workspace-identity.mjs" check "$state")
        read -r selected_workspace selected_plan <<< "$identity"
      fi
    fi
    prepare_runtime "$1"
    if [[ $1 != serve && $1 != serve-test ]]; then
      check_auth 0
      login_args=(--codex-login)
      case $1 in
        login-device) login_args=(--codex-device-login) ;;
        login-manual)
          login_args+=(--no-browser)
          printf '%s\n' '在你选定的浏览器打开下方授权网址。无需设备码；优先让本机自动接收回调。' \
            '若浏览器已跳到 localhost 但终端未收到回调，等原版终端提示后，仅在此终端粘贴本次回调网址。不要把它发到聊天。' ;;
      esac
      exec 3<&0
      run "${login_args[@]}" <&3 3<&- &
      pid=$!
      exec 3<&-
      wait "$pid" || fail '原版 Codex OAuth 登录未完成。'
      pid=''
      if [[ "$scoped" == yes && -z "$staging" ]]; then
        node "$root/pool/workspace-identity.mjs" commit "$state" "$temp/login-auth" "$account_proxy"
      fi
      check_auth 1
      printf '%s\n' '已确认本机凭证保存成功，可以运行 serve。'
    else
      printf '启动本机反代：http://127.0.0.1:%s/v1（Ctrl-C 停止）。\n' "$port"
      run --local-model > "$temp/start.log" 2>&1 &
      pid=$!
      wait "$pid" || fail "服务退出；请检查 $port 端口是否被占用。"
      pid=''
    fi
    ;;
  verify)
    [[ $# -le 2 ]] || fail '用法：bash local.sh verify [all|single|pool]'
    mode=${2-all}
    case "$mode" in all|single|pool) ;; *) fail '用法：bash local.sh verify [all|single|pool]' ;; esac
    verify_login
    if [[ "$mode" != pool ]]; then verify_service no '单实例原版'; fi
    if [[ "$mode" != single ]]; then verify_service yes '账号池工作区代理'; fi
    ;;
  *) fail '用法：bash local.sh init|login|login-manual|login-device|serve|verify' ;;
esac
