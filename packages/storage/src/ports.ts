import type { FileStore } from '@hi-harness/fs';

/** 注入文件访问，不允许存储实现绕过统一文件并发边界。 */
export interface StorageFileDependencies {
  files: FileStore;
}
