# @hi-harness/decision-jev

Two concrete DecisionProvider adapters share the same choice semantics:

- `createJevDecisionProvider(config)`: native TypeSafe System One (`jev`), default model `jev-latest`.
- `createJevChatCompletionsDecisionProvider(config)`: Chat Completions with the JEV `questions` extension (`jev-chat-completions`), default model `jev`.

Both accept `JevConfig`: full endpoint, optional token, headers, model and timeoutMs. A token supplies Bearer authentication; custom headers override defaults. The endpoint must implement the selected protocol. Product instructions come from the context compiler and `@hi-harness/prompts`. Shared transport in `@hi-harness/plugin-sdk` maps HTTP errors and timeouts; malformed responses reject the call. `@hi-harness/events` retains pending inputs.

See [Event and Decision](../../../docs/api/event-decision.md) for configuration, contracts and the runnable demo.

Explicit `max_tokens_exceeded` / `context_length_exceeded` HTTP 400 errors, including JSON errors wrapped by a gateway, become `input_too_large` through the shared transport. Router rejections with `origin: router` and the message beginning “Your input is larger than the context window of the requested model” receive the same classification even without an error code. Only this safe classification and HTTP status cross the boundary; raw error bodies are not logged or stored. The persistent Event service marks that event `discarded` and removes it from the evaluation queue while retaining its original facts and request for inspection. Later events continue independently. A generic parameter error remains `http_error`.

Both protocols use `decision.criteria@1.0.0` for routing and the `record` and `trash` entries of `decision.criteria@1.3.0` for memory admission. Both question types can share one request. The returned business tags remain unchanged. Confidence does not override them.

Protocol implementation lives in @hi-harness/jev-client. This package registers configurable plugins and re-exports the client factories through its existing public entry. Other plugins consume the ordinary client library directly.

Ollama 预设连接已经运行的服务。默认地址为 Runtime 所在机器的 `http://127.0.0.1:11434`，也可以填写自定义地址。Runtime 通过 `GET /api/tags` 列出已安装模型，使用同一个 JEV Client 调用 `POST /v1/systemone`。启用前会用合成事件验证所选模型，失败时保留已有配置。

需要 Bearer 鉴权的 Ollama 服务使用「JEV System One」自定义连接。填写完整的 `/v1/systemone` 地址、已安装的模型名称和 API Key。模型自动发现属于免密 Ollama 预设。
