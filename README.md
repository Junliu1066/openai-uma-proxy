# Codex 网关 · macOS

在一台 Mac 上管理多个已授权的 Codex 账号，让 UMA、Codex CLI、Claude Code 和 OpenCode 共用本机网关。你可以给某个项目固定一个账号，也可以把独立任务交给账号池分配，在管理台查看额度、延迟和每次请求的去向。

适用于 **Apple Silicon Mac、本机单用户、本人有权使用的账号和工作区**。项目通过 CLIProxyAPI 接入 Codex OAuth。模型权限和额度由上游决定。项目原创部分仅限非商业使用，见[许可](#许可)。

[界面与功能](#界面与功能) · [安装部署](#安装部署) · [首次调用](#首次调用) · [客户端接入](#客户端接入) · [日常运维](#日常运维) · [故障排查](#故障排查)

## 怎么选接入方式

| 你的场景 | 建议方式 | 请求会去哪里 |
| --- | --- | --- |
| 同一个项目要始终使用指定工作区 | 固定账号密钥 | 只发给绑定账号，不可用时返回错误 |
| 多个独立任务共用入口 | 号池密钥 | 从已启用且符合条件的账号中选择，已有任务优先沿用原账号 |
| 想先看额度，再打开指定账号的桌面端或 CLI | 账号切换器 | 手动选择账号，启动后在客户端确认实际身份 |
| 只需要给 UMA 接一个账号 | [单实例模式](#单实例模式) | 单独运行，使用自己的地址、密钥和授权目录 |

前两种方式共用 `http://127.0.0.1:18316/v1`。管理台密码用于登录网页，客户端使用网关签发的密钥。请勿把 OAuth 令牌填进客户端。

## 界面与功能

以下四张图截自本机管理台。邮箱、分组和统计数值使用演示数据，日期、密码及动态验证码已遮盖。点击图片可查看大图。

### 仪表盘

按时间、模型和分组筛选请求，查看成功率、首字延迟、Token 流速和缓存命中。排查慢请求时，先看首字延迟，再看输出流速和样本覆盖数。未确认完成的请求单列为未知。美元估值按可匹配的参考单价计算，实际订阅额度以官方读数为准。

![仪表盘（脱敏示例）](docs/screenshots/dashboard.png)

### 账号切换器

卡片并排展示套餐、健康状态、5 小时及每周剩余额度和重置时间。可以刷新额度，或从卡片打开 Codex CLI、桌面版。桌面入口依赖本机客户端及其登录状态，首次使用请在窗口内核对用户和工作区。

![账号切换器（脱敏示例）](docs/screenshots/switcher.png)

### 账号管理

按授权、冷却、模型暂停等状态筛选账号，批量启停、打标签、移动分组。展开「接入配置」可查看模型、签发固定密钥和查看额度周期历史。分组用于整理和统计，标签能改变号池优先级、参与状态和每日尝试上限。暂停标签仍允许固定密钥直连。

![账号管理（脱敏示例）](docs/screenshots/accounts.png)

### 密码与 2FA

可选的本机凭据管理页，支持搜索、批量导入和复制动态验证码。仅使用网关时可以跳过。凭据加密文件和解密密钥都在本机，能读取整个状态目录的人可能同时取得两者。

![密码与 2FA（脱敏示例）](docs/screenshots/credentials.png)

## 请求如何分配

```mermaid
flowchart LR
  C[本机客户端] --> G[本机网关]
  G -->|固定密钥| A[指定账号]
  G -->|号池密钥| P[检查会话归属、额度和健康状态]
  P --> B[符合条件的账号]
  A --> E[对应账号的独立实例和网络出口]
  B --> E
  E --> U[上游服务]
```

- 新任务会考虑可用模型、额度风险、标签和并发。任一额度窗口剩余不超过 20% 时显示预警。预警本身不会强制切换。
- 旧任务通常沿用原账号。并发已满时，可迁移任务立即尝试其他合格账号。预计额度提前耗尽时，也会优先考虑风险较低的账号。依赖上次响应、工具结果或文件的请求可能必须等待原账号恢复。缺失或冲突的归属可能返回 HTTP 409。
- 开启故障切换后，遇到特定 TLS 握手 EOF 错误，账号池会暂避故障账号 60 秒，当前请求保留原错误。已经开始输出、执行结果不确定的请求不会自动换号重放。详见[调度规则](pool/README.md)和[缓存说明](CACHE.md)。

## 安装部署

以下步骤安装带网页管理台的账号池。即使只有一个账号，也可以走这条路径。所有终端命令从项目根目录运行，使用当前 macOS 用户，无需 sudo。

### 1. 准备环境

准备 Git、支持 `node:sqlite` 的 Node.js（建议 24 系列或兼容版本）、Go（项目构建记录使用 1.26.10）和 macOS 命令行工具。如使用 Homebrew，可运行 `brew install node go git` 安装工具，并用下方命令确认版本和 SQLite 支持。首次构建需要访问 GitHub 和 Go 模块源。使用专属浏览器时需安装 Chrome。下面采用手动配置本机代理端口的方式。

```bash
git clone https://github.com/Junliu1066/openai-uma-proxy.git
cd openai-uma-proxy
node -e "require('node:sqlite')"
go version
```

### 2. 下载并构建

项目固定使用 CLIProxyAPI 8.1.16。先构建授权程序，再构建带工作区和缓存补丁的代理。第二个脚本使用离线依赖缓存，因此首次安装先补齐模块。每一步成功后再继续。

```bash
mkdir -p .build
curl -qfL --connect-timeout 20 --max-time 600 \
  https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.1.16/CLIProxyAPI_8.1.16_darwin_aarch64.tar.gz \
  -o .build/CLIProxyAPI_8.1.16_darwin_aarch64.tar.gz

# 让解压目录中的 git apply 从上游源码根目录应用补丁
export GIT_CEILING_DIRECTORIES="$(pwd -P)/.build"
bash build-diagnostics.sh
(
  set -e
  cache="$(pwd -P)/.build"
  src="$(mktemp -d "$cache/modules.XXXXXXXX")"
  tar -xzf "$cache/build-source.tar.gz" --strip-components 1 -C "$src"
  cd "$src"
  GOMODCACHE="$cache/go-mod" GOPATH="$cache/go" go mod download all
)
bash build-cache-proxy.sh
unset GIT_CEILING_DIRECTORIES
bash local.sh verify pool
```

本机自检会临时使用端口 18317，检查授权程序和代理鉴权。后面仍需本人完成授权并确认实际生成结果。

### 3. 配置账号出口

先让你的代理客户端在本机提供可用的 HTTP 代理端口。每个账号准备一个独立端口。下面的端口、名称、语言和时区均为示例，请按实际环境修改。端口必须已经可以连接，填写配置不会创建代理服务。

```bash
mkdir -p .pool-state
chmod 700 .pool-state
(umask 077 && touch .pool-state/egress.json)
chmod 600 .pool-state/egress.json
nano .pool-state/egress.json
```

首次安装写入以下内容。已有配置请保留原绑定，在 slots 数组中追加记录。语言可用 `locale -a` 查看。

```json
{
  "allowSharedIp": false,
  "verifyEgress": "enforce",
  "slots": [
    {"proxyPort": 17901, "node": "demo-a", "locale": "en_US.UTF-8", "timezone": "Etc/UTC"}
  ]
}
```

`node pool/accounts.mjs slots` 查看分配情况。登记后可用 `node pool/accounts.mjs check-egress` 实测出口。默认探测服务为 api.ipify.org，它会看到对应出口的公网 IP。固定端口本身无法证明公网 IP 或浏览器指纹始终一致。

### 4. 登录管理台并启用账号

```bash
node admin/server.mjs
```

保持此终端运行。打开 [本机管理台](http://127.0.0.1:18315/)，从同一项目的 `.pool-state/admin-password.txt` 获取密码。也可在另一个终端运行 `pbcopy < .pool-state/admin-password.txt`，粘贴后清空剪贴板。

1. 进入「账号管理」，选择登录浏览器。需要账号独立出口时，首次及后续授权都选「Chrome（账号专属代理）」。系统默认浏览器使用当前网络。
2. 点击「接入账号」，按提示完成授权并选择正确工作区。一次授权一个账号，回调需要本机 1455 端口。以管理台显示「已授权」为准。
3. 勾选允许参与调度的账号，点击「批量启用」。确认账号已入池，在账号行点击「启动」运行实例，再点击顶部「启动网关」。如果已由常驻服务托管，直接查看运行状态。
4. 在账号行打开「接入配置」，获取可用模型并签发固定账号密钥。需要自动分配时，在顶部「号池 API 密钥」单独签发。及时保存只显示一次的密钥。

## 首次调用

在另一个终端进入项目目录，输入 `bash`，再运行下面的示例。模型 ID 从「接入配置」复制。密钥在提示出现后输入，输入时不会回显。生成请求会使用账号额度。

```bash
read -r -p '模型 ID > ' UMA_GPT_MODEL
read -r -s -p '网关密钥 > ' UMA_CODEX_GATEWAY_KEY
printf '\n'
export UMA_GPT_MODEL UMA_CODEX_GATEWAY_KEY
node --input-type=module <<'JS'
const response = await fetch('http://127.0.0.1:18316/v1/responses', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ' + process.env.UMA_CODEX_GATEWAY_KEY,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    model: process.env.UMA_GPT_MODEL,
    input: [{role: 'user', content: [{type: 'input_text', text: '只回复 OK'}]}],
    stream: false
  }),
  signal: AbortSignal.timeout(90000)
})
if (!response.ok) throw new Error('HTTP ' + response.status)
const result = await response.json()
const answer = result.output?.flatMap(item => item.content ?? [])
  .filter(part => part.type === 'output_text').map(part => part.text).join('')
if (!answer) throw new Error('未收到文本，请查看管理台请求状态')
console.log(answer)
JS
```

确认收到预期文字，再到仪表盘查看对应请求。若到此结束，运行 `unset UMA_CODEX_GATEWAY_KEY UMA_GPT_MODEL`。

## 客户端接入

**UMA 或其他兼容客户端**。新建自定义供应商，协议选 OpenAI Responses，Base URL 填 `http://127.0.0.1:18316/v1`。填入固定或号池密钥，选择已核实的模型，用新会话发送短消息。若客户端要求完整端点，填 `http://127.0.0.1:18316/v1/responses`。

**命令行客户端**。先安装对应 CLI，沿用上一步的两个环境变量。此处请使用**固定账号密钥**，若刚才用了号池密钥，重新执行上面的输入和导出命令。按需任选一行。

| 客户端 | 启动示例 | 说明 |
| --- | --- | --- |
| Codex CLI | `node clients/run.mjs codex exec --skip-git-repo-check '你好'` | 使用 HTTP Responses |
| Claude Code | `node clients/run.mjs claude -p '你好'` | 通过 Messages 接口调用所选 GPT，要求管理台自管实例，不支持 count_tokens |
| OpenCode | `node clients/run.mjs opencode run '你好'` | 使用 Chat Completions，需可用的 OpenAI 兼容 SDK |

预设使用独立临时 HOME 和空工作目录。退出后临时目录可能保留会话，按终端提示核对并清理。用完执行 `unset UMA_CODEX_GATEWAY_KEY UMA_GPT_MODEL`。详见[客户端说明](clients/README.md)。

## 日常运维

### 登录后自动启动网关

先停止前台网关及占用对应端口的独立实例，保留项目目录和已启用账号。在 macOS 图形登录会话中执行。

```bash
node admin/launch-agent.mjs install --pool
node admin/launch-agent.mjs status
```

该命令托管网关。网页管理台仍按前述命令启动。安装状态只能说明服务登记情况，请通过首次调用确认实际可用性。用户登出、机器休眠或上游失效都可能中断服务。

停止并取消网关自启动用 `node admin/launch-agent.mjs uninstall`。前台管理台用 Ctrl-C 停止。卸载常驻任务会保留账号数据。

### 重新授权与恢复

先停用目标账号并停止实例，再从切换器重新授权原用户和工作区。专属 Chrome 会复用账号配置和 Cookie，打开前比较代理公网 IP 与首次记录。查询失败或地址变化时，请先检查代理。

删除管理台账号可能中断请求，并撤销其独立密钥。历史统计、私有 HOME、独立桌面登录和号池密钥可能继续保留。退役设备时请单独处理这些数据。

### 单实例模式

只需单账号时，完成上面的下载和授权程序构建即可。该脚本默认使用本机代理 `127.0.0.1:7897`，请先确认可用。依次运行以下命令。

```bash
bash local.sh verify single
bash local.sh init
bash local.sh login
bash local.sh serve
```

客户端地址改为 `http://127.0.0.1:8317/v1`，使用 `.state/client.key`，可通过 `pbcopy < .state/client.key` 复制。Ctrl-C 停止服务。

## 故障排查

| 现象 | 先检查什么 |
| --- | --- |
| 管理台连不上 | 查看启动终端打印的地址。端口冲突时可用 `node admin/server.mjs --port 0` 分配空闲端口 |
| 提示缺少出口或无法读取额度 | 检查 slots、端口是否监听、绑定是否正确，再刷新额度。未知读数按未知处理 |
| 浏览器成功但管理台仍待授权 | 检查回调端口和授权是否仍在等待。必要时在原授权面板手动提交完整回调，仅在本机操作 |
| 返回 401 | 检查端口、密钥类型和密钥是否已轮换。上游授权失效时重新授权 |
| 返回 409 或旧会话无法继续 | 先核对上一次操作是否已生效。无法恢复归属时，新建会话并用文字提供上下文，避免重放可能已执行的工具动作 |
| 返回 429、503 或一直冷却 | 查看账号和模型的具体原因、官方重置时间及可用候选。等待恢复后再试 |
| 构建提示离线找不到模块 | 检查首次下载是否完成，确认模块缓存位于本项目的 `.build/go-mod` |

## 安全与备份

仅在可信的本机环境运行。保持服务监听回环地址。模型请求会转发给上游，额度查询和授权也需要联网。请遵守账号和工作区的使用约定。

保护 `.pool-state/`、`.state/`、浏览器配置、临时客户端目录及备份。分享问题时只提供脱敏的错误阶段和状态码，遮盖邮箱、账号标识、出口、授权链接、密码、密钥和动态验证码。管理台中的测试请求可能消耗额度。

### 升级前检查会话归属

升级前先安排停机，停止常驻网关和管理台，备份同一时点的私有状态和配套程序版本。对**离线、一致的状态副本**运行下列只读检查，不要对运行目录执行，也不要只复制运行中的 SQLite 主文件。命令需要支持 `node:sqlite` 的 Node.js；显式给出副本目录的物理绝对路径（macOS 可在已核对的目录中用 `pwd -P` 查看）。目录须由当前用户独占（0700），数据库是当前用户的普通单链接文件（0600）。若有 WAL、SHM 或 journal 旁文件，先获取完整一致的独立快照；不要手删旁文件来通过预检。

```bash
node admin/binding-preflight.mjs '/离线副本目录的绝对路径'
```

输出只含汇总，不列账号、会话、绑定键或身份值。`no_database` 和 `no_table` 分别表示副本没有绑定库或没有绑定表，不等于在线会话安全。`inspected` 按 task（任务）、response（父响应）、link（回复或工具关联）列出 `ownerPresent`（字段格式完整，**未核对当前身份**）、`missingOwner`（缺归属，含没有 owner 列的旧库）、`ambiguous`（明确的歧义标记）、`invalid`（异常记录）；`unknownKind` 是未知类型行数。退出 0 表示查询结束，不是准许上线；非零表示未能判定，不应当作零风险。此检查不会迁移、补写或清理绑定。

**旧会话不能续接时**：先核实最后一次操作是否已经执行。新建会话，把目标、约束、已确认的结果和待办整理成**完整普通文本**，作为新的用户消息提交；不能只发“继续”。不要带旧会话 ID、`previous_response_id`、turn state、缓存键、工具调用或结构化工具结果。**不得重放工具**，尤其是付款、发送、写入等可能已生效的动作；结果未知就先到原系统核实。临时无法读取原账号身份时，先恢复身份读取，不要换号续接或回填旧记录。

**升级与回退必须成套进行**：确认预检结果后，同步升级管理台和所有使用该状态目录的网关，再启动服务。需要回退时先停止两端，保留故障现场和升级后的状态；核对备份后，同步恢复配套旧版本与升级前同一时点的状态。不要新旧混跑、不要让旧程序直接打开新版状态，也不要删除绑定或猜填 owner 来恢复续接。回退后备份时点以后的会话状态可能不可用；不要为补齐这段历史而重放请求。


## 许可

原创部分采用 [PolyForm Strict 1.0.0](LICENSE)，仅限许可列明的非商业用途，未授予修改或再分发权。其他用途请先取得相应授权。

感谢 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)。上游代码及补丁中来自上游的部分保留 [MIT 许可和版权声明](CLIProxyAPI-LICENSE.txt)。
