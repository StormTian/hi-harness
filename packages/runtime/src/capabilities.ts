import type { RuntimeCapabilities, RuntimeKind } from '@hi-harness/contracts';
import type { HarnessInfo, ConversationActions } from '@hi-harness/harness-adapter';

/** Project the current native status and Adapter action reasons onto a hi harness Profile. */
export function runtimeCapabilities(
  kind: RuntimeKind,
  info: HarnessInfo,
  actions: ConversationActions,
): RuntimeCapabilities {
  return {
    kind,
    version: info.version ?? 'unknown',
    supportsResume: actions.driver.capabilities['session.resume'].status === 'supported',
    supportsTurnStart: actions.driver.capabilities['turn.start'].status === 'supported',
    supportsSteer: info.capabilities.steer,
    supportsCurrentRunSteer: info.capabilities.currentRunSteer === true,
    supportsInterrupt: info.capabilities.interrupt,
    supportsToolBridge: info.capabilities.tools,
    promptModes:
      actions.driver.capabilities['session.instructions'].status === 'supported'
        ? ['append', 'replace']
        : [],
    enforcement: 'cooperative',
    actions: actions.actions,
  };
}
