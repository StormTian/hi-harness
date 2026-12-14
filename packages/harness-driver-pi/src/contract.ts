import type { CustomModel, ShellEnvironment } from '@hi-harness/harness-adapter/driver';

export interface PiOptions {
  cwd: string;
  command?: string;
  commandArgs?: string[];
  /** Complete child process environment when provided by the executing Runtime. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Maximum wait for a native reply or an inactive turn, excluding interactive approval waits. */
  timeoutMs?: number;
  /** Disable built-in and extension tools for an isolated, unattended inference process. */
  disableTools?: boolean;
  customModels?: readonly CustomModel[];
  /** Explicit native history directory. Omission keeps sessions in memory. */
  sessionDir?: string;
  /** Host-owned environment, prepared after command approval and released with this driver. */
  shellEnvironment?: ShellEnvironment;
}

export type HarnessConfiguration = PiOptions;
export interface PluginOptions {}
export interface PluginResults {}
