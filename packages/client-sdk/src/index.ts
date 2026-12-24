export type * from './api.js';
export { createMemoryClient, type MemoryClient } from './memory.js';
export { createGatewayClient, GatewayClientError } from './client.js';
export type { GatewayClient, GatewayClientOptions, SyncOptions, SyncConnection } from './client.js';
export { createIngestionClient } from './ingestion.js';
export {
  createChatClient,
  isChatMediaPath,
  chatAttachmentUploadPath,
  chatAttachmentContentPath,
  type ChatSendReceiptOptions,
  type GoalEditResult,
  type TaskPatchInput,
  type ChatTransport,
  type MemoryDocument,
  type MemoryEntry,
  type MemoryEntryCard,
  type MemoryEntryInput,
  type MemoryEntryPatch,
  type MemoryGenerationModelSelection,
  type MemoryDirectGenerationConfig,
  type SkillSummary,
  type SkillPackage,
} from './chat.js';
export { createSyncConnection, webSocketTransport } from './sync.js';
export type { SyncState, SyncSocket, SyncTransport, SyncReceiver } from './sync.js';
export type { ChatWatchOptions, ChatSubscription } from './chat-sync.js';
export {
  createDeviceClient,
  loginDevice,
  pairDevice,
  pairWithTicket,
  parsePairingUri,
  type DeviceClient,
  type DevicePasswordLoginInput,
  type DirectTrustTransport,
  type LoginDeviceOptions,
  type PairDeviceInput,
  type PairDeviceOptions,
  type PairWithTicketOptions,
  type ParsedPairingTicket,
} from './device.js';
export { numberFootnoteIdentifiers } from './markdown.js';
export {
  chatInlineImagePath,
  isChatInlineImagePath,
  readChatInlineImage,
  splitChatInlineImages,
  type ChatInlinePart,
} from './chat-inline-images.js';
