import type { ShellEnvironment } from '@hi-harness/harness-adapter/driver';

export interface ClaudeCodeOptions {
  cwd: string;
  command?: string;
  commandArgs?: string[];
  /** Complete child process environment when provided by the executing Runtime. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Maximum idle wait for a turn or startup handshake, excluding interactive approvals. */
  timeoutMs?: number;
  model?: string;
  /** Host-owned environment, prepared for this driver lifecycle. */
  shellEnvironment?: ShellEnvironment;
}

export type HarnessConfiguration = ClaudeCodeOptions;
export interface PluginOptions {}
export interface PluginResults {}
