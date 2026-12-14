# @hi-harness/jev-client

JEV System One 与 Chat Completions questions 扩展的共享协议实现，不注册插件、不选择发行、不绑定内部接口或身份。服务地址和认证请求头由调用方注入。

公开 `createJevDecisionProvider`、`createJevChatCompletionsDecisionProvider` 与 `JevConfig`；普通 JEV 插件和专属认证适配均依赖此库，不能互相依赖插件。协议行为、错误分类、Prompt 版本保持原实现。验收使用现有 Decision 协议与错误测试。

两个协议均支持在同一请求内发送路由三选一和记忆二选一，分别使用原路由标准及记忆准入标准。

两个协议入口统一限制最终序列化请求总长为 60,000 个 JavaScript UTF-16 字符单元，同时将每道题与共享 state 组成的完整单题请求限制为 30,000 字符单元。两项均包括外层 JSON、转义、判断指令、题目材料和省略提示；字符预算不是精确 token 计数。未超限保持原文；超限沿用头尾各半裁剪 state 文本的方式，中间标注省略，固定指令保持完整。原始 DecisionInput、Event 及后续 Runtime 材料不变；原始请求查看器记录实际发送的裁剪后请求。固定请求部分本身超过总预算或单题预算时返回 input_too_large，不发送超限请求。

`requestJevChoices(config, {state, questions})` 发送调用方定义选项的选择题（Chat Completions questions 扩展），返回每题的选项、置信度和各选项概率；答案缺失或不在选项内视为 invalid_response。与 Decision 不同，它不裁剪 state：裁掉材料会让题目指向模型没看到的内容，因此超出 60,000 字符预算时直接返回 input_too_large，由调用方先控制材料规模。调用方可用 `fitsJevChoices(model, {state, questions})` 预检，同发送路径采用相同的请求体结构和字符预算。
