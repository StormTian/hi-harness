import type { DriverPort } from '@hi-harness/harness-adapter/driver';
import type { HarnessConfiguration } from '@hi-harness/harness-driver-antigravity/contract';
import { AntigravityDriver } from './adapters/antigravity.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new AntigravityDriver(options);
}
export const modelProtocols = AntigravityDriver.customModelProtocols;
