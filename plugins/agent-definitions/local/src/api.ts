import type { DataScope } from '@hi-harness/contracts';

export interface LocalAgentSettings {
  /** Default Agent's display name. Other Agents retain their directory name. */
  name?: string;
  /** Relative to hh.json's directory; null clears an inherited Soul path. */
  soulPath?: string | null;
  /** PA workspace root; the provider appends a full-scope hash. Does not configure native cwd. */
  workspaceRoot?: string;
  /** @deprecated Use workspaceRoot. Both names must resolve to the same root when supplied. */
  workspace?: string;
}
export interface LocalAgentOverride extends LocalAgentSettings {
  scope: DataScope;
}
export interface LocalAgentConfig extends LocalAgentSettings {
  overrides?: readonly LocalAgentOverride[];
}
