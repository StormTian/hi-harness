import type { DriverPort } from '@hi-harness/harness-adapter/driver';
import type { HarnessConfiguration } from '@hi-harness/harness-driver-opencode/contract';
import { OpenCodeDriver } from './adapters/opencode.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new OpenCodeDriver(options);
}
export const modelProtocols = OpenCodeDriver.customModelProtocols;
