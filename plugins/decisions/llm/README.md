# @hi-harness/decision-llm

`createOpenAiCompatibleDecisionProvider(config)` uses Chat Completions JSON mode. `createAnthropicDecisionProvider(config)` uses Messages with a forced `submit_decisions` tool as its output schema. Neither runs tools or downstream agents.

Both accept `LlmDecisionConfig`: full endpoint, required model, optional token, headers, timeoutMs and maxOutputTokens. The selected model must support JSON mode and max_tokens (OpenAI compatible), or forced tool choice (Anthropic). Shared transport comes from `@hi-harness/plugin-sdk`; output instructions are `decision.answers@1.1.0`, using the same `decision.criteria@1.0.0` choice meanings as JEV, in `@hi-harness/prompts`.

Truncation, refusal, malformed JSON and invalid tags reject the call. The event host validates question completeness and constructs the original-event/target mapping. See [Event and Decision](../../../docs/api/event-decision.md) for authentication, configuration examples and runnable verification.
