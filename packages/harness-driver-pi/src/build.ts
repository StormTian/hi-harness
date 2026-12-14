import type { DriverPort } from '@hi-harness/harness-adapter/driver';
import type { HarnessConfiguration } from '@hi-harness/harness-driver-pi/contract';
import { PiDriver } from './adapters/pi.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new PiDriver(options);
}
export const modelProtocols = PiDriver.customModelProtocols;
