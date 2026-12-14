import { DshDriver } from './index.js';
import type { DshOptions } from '@hi-harness/harness-driver-dsh/contract';

export function createDriver(options: DshOptions) {
  return new DshDriver(options);
}

export const modelProtocols = [] as const;
