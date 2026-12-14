# @hi-harness/website

本版是本地开发调试界面，用于检查 Gateway / 主聊协议，正式产品网站待实现。

运行根目录 `pnpm dev:debug`，打开 http://127.0.0.1:4318。页面提供开发账号切换、Agent 创建/切换、唯一主聊/历史、消息幂等重发、执行取消/核对、WS 事件与重连、HTTP 接口探针。DEBUG ECHO 模式始终显示，不代表真实 Agent 能力。

TypeScript + 原生 DOM，通过 @hi-harness/client-sdk 调用 API，不读取数据库。esbuild 输出 dist/debug，预览服务位于 scripts/dev/debug.mjs。输入和返回内容通过 textContent 渲染，令牌仅在内存中使用。切换账号/Agent 会清空旧游标、历史、插件结果和草稿，并忽略旧请求返回。本机开发脚本提供两个账号的临时认证配置；不要公开部署这个预览服务。

插件调试面板提供目录/状态、JSON 配置、启停与示例 HTTP/主聊推送/Storage 调用。启用 debug-tools 后可通过 Echo 检查 Prompt 修改；运行时管理的已注册插件可配置和启停，示例快捷调用仅适用于 debug-tools。接口见 [插件 MVP](../../docs/api/plugins-mvp.md)。

hh.json 管理的插件显示配置来源并禁用配置/启停按钮，静态参数不回传页面；编辑本地文件后重启。模型厂商 API Key 仅留在服务端，不经 /dev-config 提供给页面。
