# @hi-harness/openai-decisions-client

共享 OpenAI Decisions choice 协议。调用方提供模型名和发送函数，客户端负责构造问题、记录用量和校验完整答案。官方端点与认证配置由插件持有。

每道目标路由题使用原有 `do / wait / record` 选项。记忆题可以随路由题一起发送，独立使用 `record / trash` 及对应的准入条件。请求按实际序列化正文限制为 60,000 个 UTF-16 字符单元，单题含共享输入限制为 30,000 个。仅裁剪共享输入，题目与选项保持完整。
