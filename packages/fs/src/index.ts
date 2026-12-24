export type * from './api.js';
export {
  prepareLocalDatabaseFile,
  readPackageText,
  readLocalConfigText,
  isInvalidConfigContentError,
} from './local.js';
export {
  readOptionalTextFile,
  readOptionalTextFilePrefix,
  localFileRevision,
  prepareFilePath,
  fileModifiedAt,
  localFileSize,
  getLocalFileSizeBytes,
  getLocalPathSizeBytes,
  listLocalSqliteFiles,
  getAvailableDiskSpaceBytes,
  inspectLocalSqliteFile,
  isLocalExecutableFile,
  isLocalRegularFile,
  resolveLocalExecutableFile,
  type LocalSqliteFileInspection,
  type LocalSqliteInstanceFiles,
} from './local.js';
export { readTextFile } from './read-text.js';
export {
  canonicalWorkspaceRoot,
  resolveWorkspaceFile,
  statWorkspaceFile,
  fingerprintWorkspaceFile,
  readWorkspaceText,
  readWorkspaceBytes,
  readWorkspaceFileWithMeta,
  toAuthorizedRelativePath,
  inspectSafeImage,
  sniffSafeImageMimeType,
  type SafeImageInfo,
  WorkspaceReadError,
} from './workspace-read.js';
export { readLogWindow, streamLogWindow } from './log-window.js';
export {
  acquireDirectoryMigrationLock,
  acquireStorageFileLock,
  acquireStorageProcessLock,
  retainPrivateSnapshot,
  expirePrivateSnapshot,
  ensurePrivateDirectory,
  writeReadOnlySnapshot,
  writePrivateExecutable,
  archivePrivateFiles,
  assertExistingPrivateFile,
  createPrivateDirectory,
  DIRECTORY_MIGRATION_LOCK_PREFIX,
  DIRECTORY_SWAP_JOURNAL_PREFIX,
  STORAGE_PROCESS_LOCK_FILENAME,
  DirectoryMigrationLockBusyError,
  directoryMigrationLockPath,
  directorySwapJournalPath,
  DirectoryTargetNotEmptyError,
  isLocalDirectoryEmptyOrMissing,
  listActiveDirectoryMigrationLocks,
  preparePrivateFile,
  publishStagedPrivateDirectory,
  recoverInterruptedDirectorySwap,
  replacePrivateDirectory,
  storageFileLockPath,
  syncPrivateDirectoryTree,
  syncPrivateFile,
  writePrivateTextFile,
  copyPrivateFile,
  publishPrivateTextSnapshot,
  updatePrivateTextFile,
  readPrivateBytesFile,
  updatePrivateBytesFile,
  removePrivateFile,
  appendPrivateTextFile,
  readPrivateTextRange,
  type AcquireStorageProcessLockOptions,
  type DirectoryMigrationLockRecord,
  type DirectorySwapJournal,
  type DirectorySwapRecoveryResult,
  type PublishStagedPrivateDirectoryOptions,
  type RecoverInterruptedDirectorySwapOptions,
  type StorageProcessLockRecord,
} from './private-files.js';
export { readTextFileSync } from './read-text-sync.js';
export { publishPrivateEntries } from './private-entries.js';
export {
  prepareAgentWorkspace,
  localDirectoryHasEntries,
  isVisibleDirectoryName,
  listDirectories,
  listRegularFiles,
  writeDirectorySnapshot,
  syncDirectoryCopies,
  removeDirectory,
} from './local.js';
export { readNpmArchive } from './npm-archive.js';
export { readPackageAsset } from './package-asset.js';
export {
  copyInstallPayload,
  hashLocalFile,
  createPrivateTempDirectory,
  installPrivateDirectory,
  isPrivateTempDirectoryError,
  openPrivateAppendFile,
  PrivateTempDirectoryError,
  withPrivateTempDirectory,
} from './private-install.js';
export { projectDirectory, resolveCanonicalPath, resolveContainedLocalPath } from './local.js';

export {
  cleanupInterruptedArchiveInstalls,
  withInstallDownloadDirectory,
} from './interrupted-install.js';
export { createPrivateFile, readLocalFileChunks } from './private-stream.js';
export {
  cleanupAbandonedStagedCleanupTarget,
  computeStableFileKey,
  extractPrivatePathInode,
  identifyPrivatePath,
  privatePathsOverlap,
  verifyAndCleanupPrivateDirectory,
  verifyAndCleanupPrivateFile,
  verifyCleanupProofIdentity,
  type CleanupAbandonedStagedTargetOptions,
  type PrivatePathIdentity,
  type VerifyAndCleanupPrivateDirectoryOptions,
  type VerifyAndCleanupPrivateFileOptions,
  type PrivateDirectoryCleanupResult,
} from './private-cleanup.js';
