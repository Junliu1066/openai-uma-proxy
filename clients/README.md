# 用 Claude Code、Codex CLI 或 OpenCode 接入固定账号

从管理台目标账号行的「接入配置」取得固定用户 Key，并从该账号的模型目录选一个可用的 GPT 模型 ID。不要用号池 Key、启动 Key、管理密码或上游令牌。先确认本机网关由自己控制；回环地址本身不能证明监听者身份。Claude Code 还要求网关使用本服务管理的账号执行器。

在包含 `clients/` 的项目根目录打开 Bash，输入模型和 Key，再选下面**一条**启动命令。默认网关端口为 18316；使用其他端口时先设置 `UMA_GATEWAY_PORT`。实际调用可能消耗该账号额度。

```bash
read -r -p 'GPT 模型 ID：' UMA_GPT_MODEL
read -r -s -p '固定账号用户 Key：' UMA_CODEX_GATEWAY_KEY; printf '\n'
export UMA_GPT_MODEL UMA_CODEX_GATEWAY_KEY
```

| 已安装的客户端 | 示例命令 | 使用的接口 |
|---|---|---|
| Claude Code | `node clients/run.mjs claude -p '你好'` | `/v1/messages`；根地址不带 `/v1`，各档位和子代理都用所选 GPT。`/v1/messages/count_tokens` 不支持。 |
| Codex CLI | `node clients/run.mjs codex exec --skip-git-repo-check '你好'` | `/v1/responses`；使用 HTTP，不启用 WebSocket。 |
| OpenCode | `node clients/run.mjs opencode run '你好'` | `/v1/chat/completions`；需要本机已有 `@ai-sdk/openai-compatible`，主模型与小模型相同。 |

退出后运行 `unset UMA_CODEX_GATEWAY_KEY UMA_GPT_MODEL UMA_GATEWAY_PORT`。预设每次创建独立的临时 HOME、空工作目录和私有配置，不覆盖原客户端配置，也不把 Key 写进预设文件。打印的目录会保留，可能含客户端会话记录，请核对后自行清理。再次用原命令启动即可返回原配置。预设不等于操作系统沙箱，只使用可信客户端、插件与参数。
