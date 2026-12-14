# @hi-harness/policy

权限、授权、审批、预算和执行边界；模型文本和插件请求不能自行授予权限。

已实现 Computer Use 应用授权存储：createComputerUseAccess 使用宿主原始 Storage 事务，按 tenant/account/Agent、主体、执行器、MCP 服务和应用 ID 隔离长期授权。只有当前待处理的应用访问请求经用户“始终允许”后才能由 Runtime Host 写入；普通工具审批不能转成长效授权。读取、保存、完整分页和撤销均走同一数据库；重启保留，清空本地数据后清除。应用授权不替代业务审批条件，也不覆盖来源自身或组织策略。

相关回归见[persistent-grants.integration.test.mjs](../../tests/policy/persistent-grants.integration.test.mjs)。通用 PolicyService.evaluate、预算等仍为接口骨架，未实现。
