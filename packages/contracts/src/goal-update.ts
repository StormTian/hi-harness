import type { ProgressCard, ProgressKind } from './goal.js';
export type { ProgressCard, ProgressKind };

/** Progress projection for older desktop clients. */
export interface GoalUpdate {
  title: string;
  content: string;
  evidenceRefs: string[];
  notifyMain: boolean;
  card?: {
    title: string;
    metrics: { label: string; value: string; target: string; note: string }[];
  };
  updateId: string;
  goalId: string;
  goalTitle: string;
  conversationId: string;
  runId: string;
  publishedAt: string;
}

export const PROGRESS_EMOJI_MAX_UNITS = 32;
// Hermes cannot compile Unicode sets. Keep shared imports usable and fall back to the default emoji.
function progressEmojiPattern(): RegExp | undefined {
  try {
    return new RegExp('^\\p{RGI_Emoji}$', 'v');
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const RGI_EMOJI_RE = progressEmojiPattern();

export function isProgressKind(value: unknown): value is ProgressKind {
  return value === 'update' || value === 'risk' || value === 'insight';
}

export function defaultProgressEmoji(kind: ProgressKind | undefined): string {
  if (kind === 'risk') return '⚠️';
  if (kind === 'insight') return '💡';
  return '📌';
}

export function validateProgressEmoji(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw.length === 0 || raw.length > PROGRESS_EMOJI_MAX_UNITS) return undefined;
  return RGI_EMOJI_RE?.test(raw) ? raw : undefined;
}

export function resolveProgressEmoji(kind: ProgressKind | undefined, emoji?: unknown): string {
  if (kind === 'risk') return '⚠️';
  return validateProgressEmoji(emoji) ?? defaultProgressEmoji(kind);
}

/** Reference the source artifact without copying the file. */
export interface ProgressSourceRef {
  conversationId: string;
  artifactId: string;
}

export interface ProgressAttachmentMeta {
  ref: string;
  name: string;
  mediaType?: string;
  sizeBytes?: number;
  /** Host-computed digest of local bytes at publication. */
  sha256?: string;
  source: ProgressSourceRef;
}

export interface ProgressCoverMeta {
  alt?: string;
  /** Host-computed digest of local bytes at publication. */
  sha256?: string;
  source: ProgressSourceRef;
}

/** Optional metadata in the existing progress-meta collection. */
export interface ProgressMetaV1 {
  version: 1;
  kind: ProgressKind;
  emoji?: string;
  goalSessionId?: string;
  taskId?: string;
  cover?: ProgressCoverMeta;
  attachments?: readonly ProgressAttachmentMeta[];
  requestDigest?: string;
  mediaDigest?: string;
  sourceConversationId?: string;
  sourceArtifactRoot?: string;
  /**
   * Reserved for controlling whether a published progress record is shown in the global updates feed.
   * When omitted, published progress records remain visible in the global feed by default.
   * Not yet enabled; do not write `false` or filter on this field in Phase 1.
   */
  showInFeed?: boolean;
}

/** Client-facing attachment fields omit internal source identifiers. */
export interface GoalUpdateV2Attachment {
  ref: string;
  name: string;
  mediaType?: string;
  sizeBytes?: number;
}

export interface GoalUpdateV2Cover {
  url: string;
  alt?: string;
}

export interface ProgressInlineImageRef {
  index: number;
  alt: string;
  url: string;
  available: boolean;
}

export interface GoalUpdateV2FeedItem {
  updateId: string;
  seq: number;
  goalId: string;
  goalTitle: string;
  taskId?: string;
  taskTitle?: string;
  kind: ProgressKind;
  emoji: string;
  title: string;
  preview: string;
  hasDetail: boolean;
  publishedAt: string;
  cover?: GoalUpdateV2Cover;
  firstAttachment?: GoalUpdateV2Attachment;
  extraAttachmentCount: number;
}

export interface GoalUpdateV2FeedPage {
  /** All matching reports in the first goal-scoped history snapshot, before pagination. */
  totalCount?: number;
  items: GoalUpdateV2FeedItem[];
  nextCursor?: string;
  latestSeq: number;
  hasMoreNewer?: boolean;
}

export interface GoalUpdateV2Detail {
  updateId: string;
  seq: number;
  goalId: string;
  goalTitle: string;
  taskId?: string;
  taskTitle?: string;
  kind: ProgressKind;
  emoji: string;
  title: string;
  content: string;
  publishedAt: string;
  cover?: GoalUpdateV2Cover;
  attachments: GoalUpdateV2Attachment[];
  inlineImages: ProgressInlineImageRef[];
  evidenceRefs: string[];
  card?: ProgressCard;
}
