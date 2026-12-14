# @hi-harness/identity

PA 目录在创建默认 PA 或额外 PA 时保存当时的 App 展示语言。该值提供给宿主初始化缺失的人设文件，切换界面语言不修改已有 PA 的初始选择。

Tenant、Account、Agent 归属、设备身份与认证主体；不信任请求正文中的身份。

已实现 `createAgentDirectory(storage)`：按 AccountScope 持久保存 Agent 目录，提供 ensureDefault/list/create/resolve。每个账号有独立的 default Agent，create 使用 clientAgentId 幂等，当前最多 100 个 Agent；resolve 校验账号归属后生成 RequestContext。只注入原始 Storage，目录使用 accountTransaction，不允许 Agent 插件拦截。

可注入第二个参数 AgentDefineProvider。list/create/ensureDefault 用解析后的名称展示，原始目录名称继续用于创建幂等；getDefinition 在确认归属后返回校验过的 AgentDefinition。rename 持久保存当前账号内指定 PA 的名称覆盖，优先于 Provider 名称，适用于 default Agent；不改变 Agent ID、工作空间或主聊绑定。Provider 调用在目录事务之外，输入使用副本，拒绝跨 scope 返回值；不把文件路径暴露到 AgentView。未注入时保留目录名称行为，新建默认名为 hi bot，getDefinition 返回 unavailable。见 [Agent 定义协议](../../docs/api/agent-definitions.md)。

`createAccountAuthentication(AccountStore)` 提供本机邮箱/密码注册、登录、会话认证与撤销，以及显示昵称和密码修改；密码加盐哈希，Token 摘要持久化，带有效期与登录限流。返回可信 AccountRequestContext，再由 AgentDirectory.resolve 选择 Agent。新注册校验邮箱格式（最长 254 字符）、去除首尾空格并统一小写；旧版用户名账号仍可登录和改密。常规注册随机生成内部 accountId；请求正文不能指定 tenant/account。邮箱所有权验证尚未接入。昵称独立于用户名并按账号保存；密码修改校验旧密码，原子撤销旧会话并签发新会话，保留账号和 Agent 归属。配置 Token 的本地账号只有昵称，没有可修改的登录密码。云登录、找回密码、设备配对与授权策略仍待实现；旧 IdentityService 的 pair/revokeDevice 仍是端口声明。principalId 表示操作主体，不能替代 accountId。见 [桌面账号与 PA](../../docs/api/desktop-accounts.md)。

通过包公开入口引用；新增共享类型先判断是否属于 contracts，模块内部类型留在本包。

外部登录采用 Provider 核实的显示名，可包含完整姓名与邮箱（上限 512 字符）；用户手动编辑昵称仍保持 80 字符上限。Provider 同时提供核实邮箱时，重新登录会原子替换仍等于该邮箱的旧默认显示名，保留已修改的自定义昵称，不改变账号 ID 或已有会话归属。账号界面与上下文身份头共用同一 AccountView。

外部账号 AccountView 携带服务端保存的 providerId，供可信客户端在 PA 切换后恢复对应登录来源的初始化；不从邮箱或用户名推断来源，不包含凭据。

账号头像通过 setAvatar 验证为最大 64 KiB 的 JPEG data URL，按可信 AccountScope 保存并随 AccountView 返回。它与昵称独立，外部登录刷新昵称不会覆盖头像；不接受客户端传入的账号归属。

桌面本机邮箱认证支持用户主动选择一次性接收当前未登录空间。服务端须同时验证配置的设备凭据和邮箱身份，注册时用新建的密码身份。账号目录绑定及未登录空间轮换持久化在同一事务；登录已有业务数据的账号、并发重复认领或过期的来源均不会合并数据。
