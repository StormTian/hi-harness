import type { ShellEnvironment } from '@hi-harness/harness-adapter/driver';

export interface AntigravityOptions {
  cwd: string;
  command?: string;
  commandArgs?: string[];
  /** Complete child process environment when provided by the executing Runtime. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Maximum wait for an ACP turn or startup handshake, excluding interactive approvals. */
  timeoutMs?: number;
  model?: string;
  /** Host-owned environment, prepared for this driver lifecycle. */
  shellEnvironment?: ShellEnvironment;
}

export type HarnessConfiguration = AntigravityOptions;
export interface PluginOptions {}
export interface PluginResults {}
