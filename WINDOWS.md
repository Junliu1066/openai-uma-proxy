# Windows 原生版：从下载到第一次请求

这是 `win` 分支的 **Windows 10/11 x64 源码预览**，不需要 WSL、Docker、Bash 或管理员常驻服务。不是预编译安装包。Windows 上的构建、登录、转发和重启请使用者按文末清单验收。只连接你有权使用、允许此接入方式的账号和工作区；上游拒绝时停止。

## 先把这段发给你自己的 AI

用能在本机读项目、执行 PowerShell 的助手打开本项目。若还没下载，可先执行下面的克隆命令。**预处理只到登录页为止**，登录、选工作区和保管密钥由你自己完成。

```text
请按本项目 WINDOWS.md 帮我预处理 Windows 原生版，不使用 WSL。
先只读核对 Git 来源、win 分支和提交号，列出本机版本、缺少的工具、端口冲突、准备访问的域名与写入目录。不要输出用户目录、环境变量全集或进程命令行。
请逐项等我同意后再联网、安装依赖、构建、创建配置和启动。只用文档列出的官方来源和固定版本；不改源码、哈希、系统代理、防火墙、执行策略或原有配置，不提权、不杀进程、不注册自启。
询问我自己的本机 HTTP 代理端口，不要猜、不扫描代理、不索取代理密码。若存在旧数据，先停下让我备份和决定，不读取内容。
按指南运行构建，核对退出码与产物摘要，然后配置并启动。只检查监听 PID 和匿名 HTTP 状态，不调用生成或付费测试。
看到登录页后停止，把浏览器交给我。不要查看密码文件、账号目录、授权链接、回调、Cookie、密钥、数据库或日志，不截图、不上传。失败时只报告失败步骤、退出码、安全的下一步；不要自动重试授权或清锁。
```

## 1. 准备环境

使用普通用户、本人独占的本地 NTFS 目录，避免共享盘、同步盘和目录联接。准备 [Git for Windows](https://git-scm.com/download/win)、[Node.js 24 LTS x64](https://nodejs.org/)（24.15 或更新的 24.x，含 `node:sqlite`）、[Go x64](https://go.dev/dl/)（至少 1.26.10）、Windows PowerShell 5.1、系统 tar 与 curl（建议 8.x）。无需 npm install。若系统策略禁止运行本地脚本，联系管理员核准，别绕过策略。

```powershell
git clone --branch win --single-branch https://github.com/Junliu1066/openai-uma-proxy.git
Set-Location .\openai-uma-proxy
git status -sb
git rev-parse HEAD
node -p "[process.platform,process.arch,process.version]"
go version
Get-Command git.exe,tar.exe,curl.exe,node.exe,go.exe
Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 1455,18315,18316 | Select-Object LocalAddress,LocalPort,OwningProcess
```

确认是 `win32`、`x64`，上述端口应空闲。1455 只在授权回调时使用，18400–19499 为账号实例预留。还需本人已经配置好的本地 HTTP 代理，支持 HTTPS CONNECT；不能填网关自身端口或仅支持 SOCKS 的端口。

## 2. 在本机构建并配置

在项目根目录执行，每一步都要先确认成功。首次 `-Prepare` 会从 GitHub codeload 下载固定的 CLIProxyAPI 8.1.16 源码，按项目 SHA-256 校验，并通过 Go 模块代理、校验服务及必要的上游仓库准备依赖。执行器沿用工作区保护补丁，Windows 不写 POSIX 缓存诊断文件。构建缓存位于 `%LOCALAPPDATA%\UMA\cli-proxy-api`，产物在项目 `.build` 下。以后缓存齐备可省略 `-Prepare`。

```powershell
powershell.exe -NoProfile -File .\windows\build.ps1 -Prepare
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
if ((Get-FileHash .\.build\cli-proxy-api.exe).Hash -ne (Get-Content .\.build\windows.sha256 -Raw).Trim()) { throw 'Hash mismatch' }
```

下面的 `7897` 只是示例，换成你已确认的实际端口。多个账号需在首次配置时按顺序一次写入多个不同端口，并使用不同出口。登记时通过各自代理向 `api.ipify.org` 核对公网地址。脚本不安装代理，也不会覆盖既有出口配置。

```powershell
node .\windows\start.mjs configure 7897
if ($LASTEXITCODE -ne 0) { throw 'Check existing settings and permissions' }
node .\windows\start.mjs
```

后续双击 `windows\start.cmd` 即可。保持窗口打开，**先完成或取消授权，再按 Ctrl+C 停止**。管理台和常驻网关在同一进程内交换状态，不需开放防火墙或跨用户命名管道。不要另开 macOS 常驻入口。

## 3. 本人接管登录

1. 浏览器打开 `http://127.0.0.1:18315/`。在资源管理器地址栏输入 `%LOCALAPPDATA%\UmaCodexGateway`，本人打开 `admin-password.txt`，只在本机管理台输入。该目录保存敏感数据，不同步、不发给助手。
2. 在账号管理页选择「系统默认浏览器」，添加账号，在官方页面本人完成 OAuth，核对目标工作区。若要求专属代理浏览器，安装 Chrome 并选择对应选项。当前预览不支持 macOS 隐私窗口自动化、桌面客户端切号、自动配置代理软件或 Mac 离线迁移工具。
3. 核对授权状态后，按需选中入池，等待约 10 秒同步。仅选择允许共同处理请求的账号。在管理台签发号池用户密钥，客户端基址填 `http://127.0.0.1:18316/v1`，模型取本机可用目录。固定账号请用该账号的用户密钥。不要使用管理密码、执行器密钥或 OAuth 凭证。
4. 真实生成、质量测试和恢复探测可能消耗额度。请先确认账号与预算，不要让助手代做真实请求或反复重试。

## 4. 使用者自测

在另一 PowerShell 窗口执行，无须密钥：

```powershell
Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 18315,18316 | Select-Object LocalAddress,LocalPort,OwningProcess
curl.exe -q --noproxy "*" -sS -o NUL -w "%{http_code}" http://127.0.0.1:18315/
curl.exe -q --noproxy "*" -sS -o NUL -w "%{http_code}" http://127.0.0.1:18316/v1/models
```

- 两端只能监听 `127.0.0.1`，应为刚启动的同一 Node 进程。首页预期 200，匿名模型请求预期 401。匿名返回 200 或进程不符时不要输入密钥。
- 本人确认客户端能读取模型；同意消耗额度后发送一条简短请求，检查流式回复、统计和账号归属。停止再启动，确认原密钥仍可用，未重复签发。
- 构建摘要不符、权限被拒、残留锁或端口冲突：停止并核对来源、本人 SID、未退出的旧实例和备份。不要清锁、删库、重置权限或强杀未知进程。只反馈版本、退出码和脱敏现象。

## 5. 可选登录自启、更新与卸载

用当前用户注册计划任务，下一次登录生效，不存密码。受管设备若拒绝注册，保留前台启动方式。以下命令按需单独运行：

```powershell
powershell.exe -NoProfile -File .\windows\task.ps1 install
powershell.exe -NoProfile -File .\windows\task.ps1 status
powershell.exe -NoProfile -File .\windows\task.ps1 uninstall
```

注销任务不会删除数据，也不等于已停服。更新前先停止服务，确认端口释放，由本人备份完整私有目录和对应程序，记录原提交。在干净的 `win` 分支执行 `git pull --ff-only origin win`，重新构建，不重复执行 configure。更新失败就停机，恢复匹配的旧程序和同一时点备份。卸载时先取消自启并停服，再移除程序目录；私有数据和构建缓存默认保留。
