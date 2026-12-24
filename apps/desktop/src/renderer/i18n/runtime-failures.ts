import type { RuntimeFailureReason } from '@hi-harness/contracts';
import type { MessageKey } from './locale-messages.js';

export const failureMessages: Record<RuntimeFailureReason, MessageKey> = {
  model_quota_exhausted: 'desktop.chat.quota',
  model_authorization_failed: 'desktop.chat.authorization',
  model_rate_limited: 'desktop.chat.rateLimit',
  model_tools_require_responses: 'desktop.chat.modelToolsRequireResponses',
  model_tool_regex_unsupported: 'desktop.chat.modelToolRegexUnsupported',
  model_tool_schema_invalid: 'desktop.chat.modelToolSchemaInvalid',
  model_request_rejected: 'desktop.chat.modelRequestRejected',
  model_context_exceeded: 'desktop.chat.contextLength',
  model_service_unavailable: 'desktop.chat.modelUnavailable',
  runtime_preparation_failed: 'desktop.chat.preparationFailed',
  background_start_expired: 'desktop.chat.deadlineMissed',
  runtime_session_busy: 'desktop.chat.codexBusy',
  runtime_rejected: 'desktop.chat.runtimeRejected',
  runtime_session_validation_unavailable: 'desktop.chat.sessionScopeUnconfirmed',
  runtime_failed: 'desktop.chat.runtimeFailed',
  runtime_timeout: 'desktop.chat.runtimeTimeout',
  runtime_wake_interrupted: 'desktop.chat.incompleteOutcome',
  runtime_connection_lost: 'desktop.chat.incompleteOutcome',
  image_input_unavailable: 'desktop.chat.imageInputUnavailable',
  image_input_limit: 'desktop.chat.imageInputLimit',
  image_input_unsupported: 'desktop.chat.imageInputUnsupported',
};
