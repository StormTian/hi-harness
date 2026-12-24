import { z } from 'zod';
import { OutputReviewModelSchema } from './output.js';
import type { RuntimeKind } from './runtime.js';

const id = z.string().min(1).max(200);
const name = z.string().trim().min(1).max(120);

export const ForkSidechatSchema = z.strictObject({
  action: z.literal('fork'),
  conversationId: id,
  /** Omit to copy the entire chat. Otherwise fork through this saved reply. */
  messageId: id.optional(),
  requestId: z.uuid(),
  title: name.optional(),
});
export type ForkSidechatInput = z.infer<typeof ForkSidechatSchema>;

export const SidechatTitleSettingsSchema = z.strictObject({
  model: OutputReviewModelSchema.nullable(),
});
export type SidechatTitleSettings = z.infer<typeof SidechatTitleSettingsSchema>;

/** hi harness folders organize conversations; they are unrelated to native projects or directories. */
export const SidechatCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('folder-create'),
    folderId: id,
    name,
    parentId: id.nullable().optional(),
  }),
  z.strictObject({ action: z.literal('folder-rename'), folderId: id, name }),
  z.strictObject({ action: z.literal('folder-move'), folderId: id, parentId: id.nullable() }),
  z.strictObject({ action: z.literal('folder-delete'), folderId: id }),
  z.strictObject({ action: z.literal('rename'), conversationId: id, name }),
  z.strictObject({ action: z.literal('move'), conversationId: id, folderId: id.nullable() }),
  z.strictObject({ action: z.literal('archive'), conversationId: id, archived: z.boolean() }),
]);
export type SidechatCommand = z.infer<typeof SidechatCommandSchema>;
export interface SidechatFolder {
  id: string;
  name: string;
  parentId: string | null;
}
/**
 * Whether the result of a sidechat dispatched from Main Chat got there. It never says that a
 * desktop notification was delivered or that the user read anything.
 */
export type SidechatHandoff =
  /** No result is recorded in Main Chat. */
  | { status: 'pending' }
  /** The result of `turnId` is saved in Main Chat. No report of it is recorded. */
  | { status: 'received'; turnId: string; receivedAt: string }
  /** Main Chat also wrote an output that reports the result of `turnId`. */
  | { status: 'reported'; turnId: string; receivedAt: string; reportedAt: string };
export interface SidechatSummary {
  conversationId: string;
  canCopy?: true;
  title: string;
  profileId: string;
  folderId: string | null;
  archived: boolean;
  createdAt: string;
  sidechatOrigin?: 'hh' | 'external';
  /** Time of the current turn's last state change, absent for a new draft. */
  updatedAt?: string;
  runtimeKind?: RuntimeKind;
  sourceLabel?: string;
  external?: boolean;
  repo?: string;
  branch?: string;
  status?: 'running' | 'attention' | 'review' | 'done';
  toolCount?: number;
  patchedFileCount?: number;
  summaryLine?: string;
  /** Present when Main Chat dispatched this sidechat. May describe a turn before the latest one. */
  handoff?: SidechatHandoff;
  autoSettled?: boolean;
  settledReason?: 'inactive' | 'spoken_to_main' | 'pr_closed' | 'task_done';
}
export interface SidechatWorkspace {
  nextCursor?: string;
  /** Existing bindings whose origin could not yet be verified. No external history is imported. */
  pendingOrigins: number;
  folders: SidechatFolder[];
  sessions: SidechatSummary[];
  sources: { profileId: string; kind: RuntimeKind }[];
}

/** Desktop sidechat Markdown and file-link offsets use this visible text. */
export function stripSidechatSystemText(text: string) {
  const visible = text
    .replace(
      /^# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gm,
      '',
    )
    .replace(/<!--\s*serverRequestId\s*=[\s\S]*?(?:-->|$)/g, '')
    .replace(/<system-reminder\s*\/>/g, '')
    .replace(/<system-reminder\s*>[\s\S]*?(?:<\/system-reminder\s*>|$)/g, '')
    .replace(
      /<(environment_context|resource_context|guardian_tool_descriptions|in-app-browser-context|external_browser_tabs|external_codex_apps_open_page|external_codex_apps_selected_page_part_\d+_of_\d+)\s*>[\s\S]*?<\/\1\s*>/g,
      '',
    );
  return visible === text ? text : visible.trim();
}
