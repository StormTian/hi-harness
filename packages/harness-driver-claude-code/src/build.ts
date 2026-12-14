import type { DriverPort } from '@hi-harness/harness-adapter/driver';
import type { HarnessConfiguration } from '@hi-harness/harness-driver-claude-code/contract';
import { ClaudeCodeDriver } from './adapters/claude-code.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new ClaudeCodeDriver(options);
}
export const modelProtocols = ClaudeCodeDriver.customModelProtocols;
