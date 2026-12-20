import type { DriverPort } from '@hi-harness/harness-adapter/driver';
import type { HarnessConfiguration } from '@hi-harness/harness-driver-codex/contract';
import { CodexDriver } from './adapters/codex.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new CodexDriver(options);
}
export const modelProtocols = CodexDriver.customModelProtocols;
export const sidechatForks = Object.freeze({
  whole: CodexDriver.forkSemantics.independentConversation,
  throughTurn: CodexDriver.forkSemantics.forkThroughTurn,
});
