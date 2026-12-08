# 反代会话适配

统一池的 Chat Completions 入口也识别 thread-id、conversation_id 和 session-id。新增识别的请求头仅用于本地路由。客户端已有缓存键保持原样。无标识时继续按既有回复和工具关联选账号，由底层代理按原规则处理缓存。不会对每次新请求随机分配缓存键。

账号实例将转换后的 Codex HTTP 请求摘要写入私有账号目录 cache-trace.jsonl。用账号和 at 对应本地历史记录，时间相同或重试时需结合 sentAt，无法唯一对应时不要归因。记录代表准备发送，不能单独证明上游收到或命中。key、instructions、tools 和 input4k 分别对应缓存键、指令、工具及输入开头最多 4096 字节的带密钥摘要。缺失用短横线。仅在同一账号且内部密钥不变时比较。短输入追加内容也会改变摘要。不同字段或采样范围之外的变化仍可能影响缓存。

文件仅当前用户可读写，超过约 1 MiB 后从头记录。无数据库或看板变更。未覆盖 WebSocket。不要开启原文请求日志。

构建使用固定 8.1.16 源码归档、Go 1.26.10 和本地模块缓存。运行 bash build-cache-proxy.sh 后用 node cache-loopback.mjs 做隔离联调。部署时同时更新 local.sh、pool/gateway.mjs、.build/cache-proxy 和校验文件。回退时恢复旧启动脚本与网关并在无请求时重启常驻服务，旧启动脚本会重新使用官方发布包。
