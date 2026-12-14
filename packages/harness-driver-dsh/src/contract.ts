import type { AcpDriverOptions } from '@hi-harness/harness-adapter/driver-acp';

export interface DshOptions extends AcpDriverOptions {
  /** Override whether DSH's read_image tool is available for image resource links. */
  readImage?: boolean;
  /** Tool names disabled in this DSH session/profile. */
  disabledTools?: readonly string[];
}
export type HarnessConfiguration = DshOptions;
export interface PluginOptions {}
export interface PluginResults {}
