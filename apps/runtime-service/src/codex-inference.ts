import type { Harness } from '@hi-harness/harness-adapter';
import type { CodexOptions } from '@hi-harness/harness-adapter/harness/codex';
import { createHarness } from '@hi-harness/harness-adapter';

/** Distribution composes the isolated, read-only native inference connection. */
export function createCodexInferenceConnection(native: CodexOptions): Harness {
  return createHarness('codex', {
    ...native,
    ephemeral: true,
    preserveNativeSession: false,
    sandbox: 'read-only',
    networkAccess: false,
    approvalPolicy: 'never',
    config: {
      ...native.config,
      'features.shell_tool': false,
      'features.apps': false,
      'features.multi_agent': false,
      'features.goals': false,
      'features.default_mode_request_user_input': false,
      'features.hooks': false,
      'features.memories': false,
      'features.image_generation': false,
      'features.view_image': false,
      'features.skip_host_skill_discovery': true,
      web_search: 'disabled',
    },
  });
}
