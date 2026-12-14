import { z } from 'zod';

const nonblank = z.string().refine((value) => value.trim().length > 0);

/** Metadata only: paths and URLs do not grant file or network access. */
export const ConversationArtifactInputSchema = z
  .strictObject({
    turnId: z.number().int().nonnegative().optional(),
    type: nonblank,
    subtype: z.string().optional(),
    title: nonblank,
    path: z.string().optional(),
    url: z.string().optional(),
    appCode: z.string().optional(),
    sourceSkill: z.string().optional(),
    summary: z.string().optional(),
    tags: z.array(z.string()).optional(),
  })
  .refine((item) => [item.path, item.url, item.appCode].some((value) => value?.trim()), {
    message: 'At least one of path, url or appCode is required',
  });

export const SaveConversationArtifactsInputSchema = z.strictObject({
  /** Optional native session reference supplied by the collector, not an authority. */
  sessionId: nonblank.optional(),
  /** Milliseconds since the epoch; shared by the batch. Defaults to server time. */
  timestamp: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
  artifacts: z.array(ConversationArtifactInputSchema).min(1),
});

export type ConversationArtifactInput = z.infer<typeof ConversationArtifactInputSchema>;
export type SaveConversationArtifactsInput = z.infer<typeof SaveConversationArtifactsInputSchema>;
export type SavedConversationArtifact = ConversationArtifactInput & { id: string };

/** Server-owned association; never accepted by the metadata reporting endpoint. */
export type ConversationArtifact = SavedConversationArtifact & {
  runId?: string;
  callId?: string;
  createdAt: string;
};

export type ArtifactPreviewUnavailableCode =
  | 'missing_or_unauthorized'
  | 'preview_service_unavailable'
  | 'not_found'
  | 'too_large'
  | 'invalid_path'
  | 'invalid_utf8'
  | 'unsupported_type'
  | 'invalid_url'
  | 'unsupported_protocol'
  | 'no_local_preview';

export type ArtifactPreview =
  | { kind: 'markdown'; content: string }
  | { kind: 'text'; content: string }
  | { kind: 'html'; content: string }
  | { kind: 'audio'; mimeType: 'audio/wav'; base64: string }
  | { kind: 'image'; mimeType: string; base64: string }
  | { kind: 'link'; url: string }
  | { kind: 'unavailable'; reason: string; reasonCode?: ArtifactPreviewUnavailableCode };
