# @hi-harness/credentials

CredentialBroker 管理 OAuth 流、凭据引用、刷新和撤销；SecretStore 可由 macOS Keychain 或私有 JSON 文件实现。引用包含 tenant/account/Agent、主体、provider 和 connectionId，不能跨作用域复用。上层业务只保存引用，不记录明文 token。

授权发起方可传入取消信号，终止本次回环监听和令牌交换，保留此前已保存的凭据。

OAuth 凭据按每次授权的 Agent 与原始主体分别存储。查询状态和撤销授权时会核对归属。

createFileSecretStore 接收宿主提供的绝对文件路径，保存 key → string 的 JSON 对象；配合现有账号/渠道 scoped store 使用，文件不存在时 read 返回 null，坏文件明确报错且不覆盖。更新由 @hi-harness/fs 加跨进程锁并原子替换，目录 0700、文件 0600；同一系统用户的其他进程仍可能读取明文。后端由调用者选择，不迁移或回退其他凭据来源。相关回归见[file-credentials.integration.test.mjs](../../tests/accounts/file-credentials.integration.test.mjs)。

`prepareLocalCodexLogin(codexHome)` 仅用于已开启本机登录复用的隔离 Codex 目录：读取本机未过期的 ChatGPT 访问令牌，原子写入权限为 0600 的原生认证快照，让继承该 CODEX_HOME 的 `codex exec` 子进程可认证。快照不含刷新令牌、不改本机登录；每次连接初始化、轮次准备和宿主处理令牌更新时同步。hi harness 保存授权对应的账号标识摘要。本机登录失效或改用其他账号时，清理独立目录的已复用快照，等待重新授权。刷新仍由本机 Codex 负责；已运行的独立 CLI 不获得宿主 RPC 刷新能力。

`createRuntimeSecretStore` 供模型密钥等 Runtime 凭据使用。托管 Windows worker 将新值经宿主的当前用户 DPAPI 加密后写回原文件，每个键使用独立的附加熵，密钥只通过标准输入输出传递。原有字符串仍可读取，该键下次写入时升级。缺少解密能力或解密失败会报错。macOS 与独立服务沿用原有私有文件实现。外部登录、浏览器会话和第三方 CLI 自有凭据各走其原存储入口。
