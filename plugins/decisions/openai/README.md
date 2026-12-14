# @hi-harness/decision-openai

通过 OpenAI `/v1/decisions` 和 `gpt-6-luna` 将现有 DecisionContext 转为 choice 问题，路由题沿用 `decision.criteria@1.0.0`，记忆题使用 `decision.criteria@1.3.0` 的 record/trash 选项。默认端点为官方地址；endpoint、token、headers 和 timeoutMs 由宿主提供。

每个问题使用原 ID 作为 name，返回结果严格校验类型、标签、重复、缺失及额外问题。拒答和非法返回进入既有 pending 流程。超过 400 个问题报告 input_too_large；空问题不发送请求。HTTP 请求原文通过宿主记录器保存，凭据仅进入请求头。

相关回归见[decision-configuration.integration.test.mjs](../../../tests/events/decision-configuration.integration.test.mjs)。
