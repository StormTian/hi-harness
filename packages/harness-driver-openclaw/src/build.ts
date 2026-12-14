import type { DriverPort } from '@hi-harness/harness-adapter/driver';
import type { HarnessConfiguration } from '@hi-harness/harness-driver-openclaw/contract';
import { OpenClawDriver } from './adapters/openclaw.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new OpenClawDriver(options);
}
export const modelProtocols = OpenClawDriver.customModelProtocols;
