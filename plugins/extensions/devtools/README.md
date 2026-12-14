# @hi-harness/plugin-devtools

显式开发示例，在默认安装清单中登记，默认禁用、启用时才导入。全部能力经 @hi-harness/plugin-sdk 注入，不导入业务包或直接访问文件。

可测试 HTTP `/status`、主聊 `/push`、Prompt 前缀，以及 `/storage` 对插件专属 collection 的读写拦截。配置支持 promptPrefix 字符串和 blockWrites 布尔值。通过 website 插件调试面板或 [插件 HTTP 接口](../../../docs/api/plugins-mvp.md) 配置/启停。

服务端示例不调用模型、真实渠道或执行器。reads/writes 只是本次实例的内存调试计数，不作为业务持久状态。

自身 package.json 的 hhPlugin.ui 声明 PC 一级页面和连接页状态 Tab，ui/ 下为独立 ESM、相对导入和 Shadow DOM 样式示例。构建生成资源文件表，服务仅向已启用此插件的 PA 下发；从桌面“插件”启用后可查看。

本插件不向主聊推荐区注入示例卡片；启用后仅提供独立调试页面和连接页状态 Tab。
