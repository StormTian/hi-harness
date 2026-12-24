import path from 'node:path';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import {
  ApplicationError,
  resolveProgressEmoji,
  type ArtifactPreview,
  type GoalProgress,
  type GoalUpdate,
  type GoalUpdateV2Attachment,
  type GoalUpdateV2Detail,
  type GoalUpdateV2FeedItem,
  type GoalUpdateV2FeedPage,
  type Page,
  type ProgressAttachmentMeta,
  type RequestContext,
} from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import {
  canonicalWorkspaceRoot,
  readWorkspaceBytes,
  sniffSafeImageMimeType,
  toAuthorizedRelativePath,
  WorkspaceReadError,
} from '@hi-harness/fs';
import type {
  FeedProgressV2Query,
  ProgressRecordWithMeta,
  SqliteStorageHandle,
} from '@hi-harness/storage';
import {
  projectProgressMarkdownForClient,
  createProgressProjection,
  scanProgressInlineImages,
} from './progress-inline-images.js';

export const INLINE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** Legacy feed contract. */
function toUpdate(progress: GoalProgress): GoalUpdate {
  return {
    updateId: progress.progressId,
    goalId: progress.subject.id,
    goalTitle: progress.subjectTitle ?? '',
    title: progress.summary,
    content: progress.content,
    evidenceRefs: [...progress.evidenceRefs],
    notifyMain: true,
    ...(progress.card ? { card: { ...progress.card, metrics: [...progress.card.metrics] } } : {}),
    conversationId: '',
    runId: progress.runId ?? '',
    publishedAt: progress.recordedAt,
  };
}

function toClientAttachment(att: ProgressAttachmentMeta): GoalUpdateV2Attachment {
  return {
    ref: att.ref,
    name: att.name,
    ...(att.mediaType ? { mediaType: att.mediaType } : {}),
    ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
  };
}

export async function resolveAuthorizedPathPair(
  root: string,
  candidate: string,
): Promise<{ root: string; relative: string } | null> {
  let canonical = root;
  try {
    canonical = await canonicalWorkspaceRoot(root);
  } catch {
    return null;
  }
  const rel =
    toAuthorizedRelativePath(canonical, candidate) ??
    (canonical !== root ? toAuthorizedRelativePath(root, candidate) : null);
  return rel ? { root: canonical, relative: rel } : null;
}

function deduplicatedProgressBody(progress: GoalProgress): string {
  const trimmed = progress.content.trim();
  if (!trimmed || trimmed === progress.summary.trim()) return '';
  return progress.content;
}

function toV2FeedItem(entry: ProgressRecordWithMeta, preview: string): GoalUpdateV2FeedItem {
  const { progress, seq, meta, taskTitle } = entry;
  const kind = meta?.kind ?? 'update';
  const emoji = resolveProgressEmoji(kind, meta?.emoji);
  const body = deduplicatedProgressBody(progress);

  const attachments = meta?.attachments ?? [];
  const first = attachments[0] ? toClientAttachment(attachments[0]) : undefined;
  const hasDetail =
    body.length > 0 ||
    progress.evidenceRefs.length > 0 ||
    Boolean(progress.card) ||
    Boolean(meta?.cover) ||
    attachments.length > 0;

  return {
    updateId: progress.progressId,
    seq,
    goalId: progress.subject.id,
    goalTitle: progress.subjectTitle ?? '',
    ...(meta?.taskId ? { taskId: meta.taskId } : {}),
    ...(taskTitle ? { taskTitle } : {}),
    kind,
    emoji,
    title: progress.summary,
    preview,
    hasDetail,
    publishedAt: progress.recordedAt,
    ...(meta?.cover
      ? {
          cover: {
            url: `/v1/goal-updates/v2/items/${encodeURIComponent(progress.progressId)}/cover`,
            ...(meta.cover.alt ? { alt: meta.cover.alt } : {}),
          },
        }
      : {}),
    ...(first ? { firstAttachment: first } : {}),
    extraAttachmentCount: Math.max(0, attachments.length - 1),
  };
}

export interface GoalUpdateServiceDeps {
  storage: SqliteStorageHandle;
  conversations?: Pick<ConversationService, 'previewArtifact'> & {
    get?: ConversationService['get'];
    getArtifactSource?: ConversationService['getArtifactSource'];
  };
  /** Resolve a trusted historical source session & authorized root for a progress item. */
  resolveTrustedSourceRoot?: (
    context: RequestContext,
    entry: ProgressRecordWithMeta,
  ) => Promise<string | null>;
}

// Let lightweight requests run between expensive cold Markdown projections.
async function mapPage<T, R>(items: readonly T[], project: (item: T) => R): Promise<R[]> {
  const output: R[] = [];
  let start = performance.now();
  for (const item of items) {
    if (performance.now() - start >= 6) {
      await yieldToIO();
      start = performance.now();
    }
    output.push(project(item));
  }
  return output;
}

export function createGoalUpdateService(deps: GoalUpdateServiceDeps) {
  const project = createProgressProjection();
  function feedItem(entry: ProgressRecordWithMeta) {
    return toV2FeedItem(entry, project(deduplicatedProgressBody(entry.progress), 180).previewText);
  }
  async function readAuthorizedArtifactSource(
    context: RequestContext,
    conversationId: string,
    artifactId: string,
  ) {
    if (!deps.conversations?.getArtifactSource) return null;
    try {
      return await deps.conversations.getArtifactSource(context, conversationId, artifactId);
    } catch {
      return null;
    }
  }

  async function resolveTrustedRoot(
    context: RequestContext,
    entry: ProgressRecordWithMeta,
  ): Promise<string | null> {
    if (deps.resolveTrustedSourceRoot) {
      return deps.resolveTrustedSourceRoot(context, entry);
    }
    if (
      entry.meta?.sourceConversationId &&
      entry.meta?.sourceArtifactRoot &&
      deps.conversations?.get
    ) {
      try {
        await deps.conversations.get(context, entry.meta.sourceConversationId);
        return entry.meta.sourceArtifactRoot;
      } catch {
        return null;
      }
    }
    return null;
  }

  return {
    /** Legacy GET /v1/goal-updates. */
    async list(context: RequestContext, cursor?: string): Promise<Page<GoalUpdate>> {
      const page = await deps.storage.goalProgress.feed(context.scope, context.principalId, {
        limit: 30,
        ...(cursor ? { cursor } : {}),
      });
      return {
        items: page.items.map(toUpdate),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    },

    /** Group feed summaries by local date without exposing internal source IDs. */
    async feedV2(
      context: RequestContext,
      query: FeedProgressV2Query = {},
    ): Promise<GoalUpdateV2FeedPage> {
      const page = await deps.storage.goalProgress.feedV2(
        context.scope,
        context.principalId,
        query,
      );
      return {
        items: await mapPage(page.items, feedItem),
        ...(page.totalCount !== undefined ? { totalCount: page.totalCount } : {}),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        latestSeq: page.latestSeq,
        ...(page.hasMoreNewer ? { hasMoreNewer: true } : {}),
      };
    },

    /** Read task progress within the authorized scope and optional goal. */
    async listByTask(
      context: RequestContext,
      taskId: string,
      query: { cursor?: string; limit?: number; goalId?: string } = {},
    ): Promise<Page<GoalUpdateV2FeedItem>> {
      const page = await deps.storage.goalProgress.listByTask(
        context.scope,
        context.principalId,
        taskId,
        {
          limit: query.limit ?? 30,
          ...(query.cursor ? { cursor: query.cursor } : {}),
          ...(query.goalId ? { goalId: query.goalId } : {}),
        },
      );
      return {
        items: await mapPage(page.items, feedItem),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    },

    /** Load the full progress entry on demand. */
    async getDetail(context: RequestContext, progressId: string): Promise<GoalUpdateV2Detail> {
      const entry = await deps.storage.goalProgress.getById(
        context.scope,
        context.principalId,
        progressId,
      );
      if (!entry) throw new ApplicationError('not_found', 'Progress update not found');

      const { progress, seq, meta, taskTitle } = entry;
      const kind = meta?.kind ?? 'update';
      const emoji = resolveProgressEmoji(kind, meta?.emoji);
      const trustedRoot = await resolveTrustedRoot(context, entry);
      const body = deduplicatedProgressBody(progress);
      const bodyScan = scanProgressInlineImages(body);
      const projected = projectProgressMarkdownForClient(body, {
        progressId: progress.progressId,
        hasTrustedSource: Boolean(trustedRoot),
        scan: bodyScan,
      });

      // Deduplicate top cover when it resolves to the exact same canonical local file as the first inline image.
      let omitDuplicateCover = false;
      if (meta?.cover && trustedRoot && projected.inlineImages.length > 0) {
        const coverArtifact = await readAuthorizedArtifactSource(
          context,
          meta.cover.source.conversationId,
          meta.cover.source.artifactId,
        );
        const coverPair =
          coverArtifact?.path && coverArtifact.fileRoot
            ? await resolveAuthorizedPathPair(coverArtifact.fileRoot, coverArtifact.path)
            : null;
        if (coverPair) {
          const coverFull = path.resolve(coverPair.root, coverPair.relative);
          const firstInline = bodyScan.localImages[0];
          if (firstInline) {
            for (const candidate of firstInline.candidates) {
              const inlinePair = await resolveAuthorizedPathPair(trustedRoot, candidate);
              if (inlinePair && path.resolve(inlinePair.root, inlinePair.relative) === coverFull) {
                omitDuplicateCover = true;
                break;
              }
            }
          }
        }
      }

      return {
        updateId: progress.progressId,
        seq,
        goalId: progress.subject.id,
        goalTitle: progress.subjectTitle ?? '',
        ...(meta?.taskId ? { taskId: meta.taskId } : {}),
        ...(taskTitle ? { taskTitle } : {}),
        kind,
        emoji,
        title: progress.summary,
        content: projected.content,
        publishedAt: progress.recordedAt,
        ...(meta?.cover && !omitDuplicateCover
          ? {
              cover: {
                url: `/v1/goal-updates/v2/items/${encodeURIComponent(progress.progressId)}/cover`,
                ...(meta.cover.alt ? { alt: meta.cover.alt } : {}),
              },
            }
          : {}),
        attachments: (meta?.attachments ?? []).map(toClientAttachment),
        inlineImages: projected.inlineImages,
        evidenceRefs: [...progress.evidenceRefs],
        ...(progress.card
          ? { card: { ...progress.card, metrics: [...progress.card.metrics] } }
          : {}),
      };
    },

    /** Reuse conversation artifact permissions and preview limits. */
    async previewAttachment(
      context: RequestContext,
      progressId: string,
      ref: string,
    ): Promise<ArtifactPreview> {
      const entry = await deps.storage.goalProgress.getById(
        context.scope,
        context.principalId,
        progressId,
      );
      if (!entry) throw new ApplicationError('not_found', 'Progress update not found');

      const attachment = entry.meta?.attachments?.find((item) => item.ref === ref);
      if (!attachment) throw new ApplicationError('not_found', 'Attachment not found');

      if (!deps.conversations) {
        return {
          kind: 'unavailable',
          reasonCode: 'preview_service_unavailable',
          reason: 'Attachment preview service is currently unavailable.',
        };
      }
      try {
        return await deps.conversations.previewArtifact(
          context,
          attachment.source.conversationId,
          attachment.source.artifactId,
          'progress',
        );
      } catch (error) {
        if (error instanceof ApplicationError && error.code === 'not_found') {
          return {
            kind: 'unavailable',
            reasonCode: 'missing_or_unauthorized',
            reason: 'The referenced attachment is missing or inaccessible.',
          };
        }
        throw error;
      }
    },

    /** Authorize the cover and verify the image before returning bytes. */
    async readCover(
      context: RequestContext,
      progressId: string,
    ): Promise<{ mimeType: string; bytes: Uint8Array }> {
      const entry = await deps.storage.goalProgress.getById(
        context.scope,
        context.principalId,
        progressId,
      );
      if (!entry || !entry.meta?.cover) {
        throw new ApplicationError('not_found', 'Cover image not found');
      }
      const artifact = await readAuthorizedArtifactSource(
        context,
        entry.meta.cover.source.conversationId,
        entry.meta.cover.source.artifactId,
      );
      if (!artifact?.path || !artifact.fileRoot) {
        throw new ApplicationError('not_found', 'Cover image unavailable');
      }
      const resolved = await resolveAuthorizedPathPair(artifact.fileRoot, artifact.path);
      if (!resolved) throw new ApplicationError('not_found', 'Cover image unavailable');
      try {
        const bytes = await readWorkspaceBytes(
          resolved.root,
          resolved.relative,
          INLINE_IMAGE_MAX_BYTES,
        );
        const mimeType = sniffSafeImageMimeType(bytes);
        if (!mimeType) {
          console.warn(
            JSON.stringify({
              event: 'progress.cover_invalid_image',
              progressId: entry.progress.progressId,
            }),
          );
          throw new ApplicationError('not_found', 'Unsupported image format');
        }
        return { mimeType, bytes };
      } catch (error) {
        if (error instanceof WorkspaceReadError) {
          throw new ApplicationError('not_found', 'Cover image unavailable');
        }
        throw error;
      }
    },

    /** Resolve by progress ID and image position without accepting a client path. */
    async readInlineImage(
      context: RequestContext,
      progressId: string,
      index: number,
    ): Promise<{ mimeType: string; bytes: Uint8Array }> {
      if (!Number.isSafeInteger(index) || index < 0) {
        throw new ApplicationError('invalid_request', 'Invalid inline image index');
      }
      const entry = await deps.storage.goalProgress.getById(
        context.scope,
        context.principalId,
        progressId,
      );
      if (!entry) throw new ApplicationError('not_found', 'Progress update not found');

      const { localImages } = scanProgressInlineImages(entry.progress.content);
      const node = localImages[index];
      if (!node) throw new ApplicationError('not_found', 'Inline image not found');

      const trustedRoot = await resolveTrustedRoot(context, entry);
      if (!trustedRoot) throw new ApplicationError('not_found', 'Inline image source unavailable');

      for (const candidate of node.candidates) {
        const resolved = await resolveAuthorizedPathPair(trustedRoot, candidate);
        if (!resolved) continue;
        try {
          const bytes = await readWorkspaceBytes(
            resolved.root,
            resolved.relative,
            INLINE_IMAGE_MAX_BYTES,
          );
          const mimeType = sniffSafeImageMimeType(bytes);
          if (!mimeType) {
            console.warn(
              JSON.stringify({
                event: 'progress.inline_invalid_image',
                progressId: entry.progress.progressId,
                index,
              }),
            );
            throw new ApplicationError('not_found', 'Unsupported image format');
          }
          return { mimeType, bytes };
        } catch (error) {
          if (error instanceof WorkspaceReadError && error.code === 'not_found') {
            continue;
          }
          if (error instanceof WorkspaceReadError) {
            throw new ApplicationError('not_found', 'Inline image unavailable');
          }
          throw error;
        }
      }
      throw new ApplicationError('not_found', 'Inline image unavailable');
    },

    // Timeline text needs only opaque image URLs. The image endpoint authorizes each read.
    projectTimeline<T extends { progressId: string; content: string }>(items: readonly T[]) {
      return mapPage(items, (item) => {
        const { previewText, scan } = project(item.content, 240);
        const { content } = projectProgressMarkdownForClient(item.content, {
          progressId: item.progressId,
          hasTrustedSource: false,
          scan,
        });
        return { ...item, content, previewText };
      });
    },
  };
}

export type GoalUpdateService = ReturnType<typeof createGoalUpdateService>;
