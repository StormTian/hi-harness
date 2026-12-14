import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createPrivateFile,
  hashLocalFile,
  installPrivateDirectory,
  isLocalRegularFile,
  prepareFilePath,
  readLocalConfigText,
  readPackageText,
  removePrivateFile,
  writePrivateTextFile,
} from '@hi-harness/fs';

type Asset = { url: string; sha256: string; bytes: number };
const runtimeManifest = new URL('./embedding-runtime.json', import.meta.url);
const modelManifest = new URL('./embedding-model.json', import.meta.url);
// Transformers' Node entry imports Sharp eagerly. The text-only component uses no image APIs.
const imageStub =
  'export default function sharp() { throw Error("Image processing is unavailable in the text embedding component"); }\n';
const runtimeEntry = 'node_modules/@huggingface/transformers/dist/transformers.node.min.mjs';
const onnxLibrary =
  'node_modules/onnxruntime-node/bin/napi-v3/darwin/arm64/libonnxruntime.1.21.0.dylib';
const onnxMirror =
  'https://registry.npmmirror.com/onnxruntime-node/1.21.0/files/bin/napi-v3/darwin/arm64/libonnxruntime.1.21.0.dylib';

async function downloadAsset(
  asset: { sha256: string; bytes: number | undefined },
  url: string,
  path: string,
  signal: AbortSignal,
  onChunk: (bytes: number) => void,
) {
  const stalled = new AbortController();
  const idleTimeoutMs = (asset.bytes ?? 0) > 1_000_000 ? 20_000 : 12_000;
  const armTimeout = () =>
    setTimeout(() => stalled.abort(new Error('embedding_download_stalled')), idleTimeoutMs);
  let timeout = armTimeout();
  try {
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, stalled.signal, AbortSignal.timeout(120_000)]),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(
        response.status === 429 || response.status >= 500
          ? 'embedding_download_transient'
          : 'embedding_download_failed',
      );
    }
    const digest = createHash('sha256');
    const file = await createPrivateFile(path);
    const reader = response.body.getReader();
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        clearTimeout(timeout);
        timeout = armTimeout();
        bytes += value.byteLength;
        if (bytes > (asset.bytes ?? 40 * 1024 * 1024))
          throw new Error('embedding_download_size_mismatch');
        digest.update(value);
        await file.writeFile(value);
        onChunk(value.byteLength);
      }
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
      await file.close();
    }
    if (
      (asset.bytes !== undefined && bytes !== asset.bytes) ||
      digest.digest('hex') !== asset.sha256
    )
      throw new Error('embedding_download_checksum_mismatch');
  } finally {
    clearTimeout(timeout);
  }
}

export async function desktopEmbeddingComponent(directory: string) {
  let runtimeText = await readPackageText(runtimeManifest);
  const windowsX64 = process.platform === 'win32' && process.arch === 'x64';
  if (windowsX64) {
    const common = Object.entries(JSON.parse(runtimeText)).filter(
      ([file]) => !file.includes('/bin/napi-v3/'),
    );
    const native = JSON.parse(
      await readPackageText(new URL('./embedding-windows.json', import.meta.url)),
    );
    runtimeText = JSON.stringify({ ...Object.fromEntries(common), ...native });
  }
  const modelText = await readPackageText(modelManifest);
  const runtimeAssets = JSON.parse(runtimeText) as Record<string, Asset>;
  const model = JSON.parse(modelText) as {
    model: string;
    revision: string;
    dimensions: number;
    files: Record<string, string>;
  };
  const metadata = {
    'model/memory-model.json': modelText,
    'node_modules/sharp/package.json': '{"type":"module","exports":"./index.js"}\n',
    'node_modules/sharp/index.js': imageStub,
  };
  const version = createHash('sha256')
    .update(runtimeText)
    .update(JSON.stringify(metadata))
    .digest('hex');
  const installed = join(directory, 'embedding', version);
  const files = [
    ...Object.entries(runtimeAssets).map(([file, asset]) => ({ file, ...asset })),
    ...Object.entries(model.files).map(([file, sha256]) => ({
      file: join('model', file),
      url: `https://huggingface.co/${model.model}/resolve/${model.revision}/${file}`,
      sha256,
      bytes: file === 'onnx/model_quantized.onnx' ? 30_468_930 : undefined,
    })),
  ].sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0));
  async function verify(location: string) {
    for (const { file, sha256 } of files) {
      const path = join(location, file);
      if (
        !(await isLocalRegularFile(path)) ||
        (await hashLocalFile(path, 'sha256', 'hex')) !== sha256
      )
        return false;
    }
    for (const [file, contents] of Object.entries(metadata))
      if ((await readLocalConfigText(join(location, file), { optional: true })) !== contents)
        return false;
    return true;
  }
  return {
    supported: windowsX64 || (process.platform === 'darwin' && process.arch === 'arm64'),
    runtime: pathToFileURL(join(installed, runtimeEntry)),
    artifactPath: join(installed, 'model'),
    model: model.model,
    // Exact size of the pinned GTE files at the revision above.
    downloadBytes:
      30_839_862 + Object.values(runtimeAssets).reduce((sum, asset) => sum + asset.bytes, 0),
    dimensions: model.dimensions,
    ready: () => verify(installed),
    async install(signal: AbortSignal, onProgress: (bytes: number) => void) {
      if (await verify(installed)) return;
      await installPrivateDirectory(installed, async (stage) => {
        let transferred = 0;
        let cursor = 0;
        const failed = new AbortController();
        const transferSignal = AbortSignal.any([signal, failed.signal]);
        await Promise.allSettled(
          Array.from({ length: 6 }, async () => {
            try {
              for (let asset = files[cursor++]; asset; asset = files[cursor++]) {
                transferSignal.throwIfAborted();
                const path = join(stage, asset.file);
                await prepareFilePath(path);
                let bytes = 0;
                const onChunk = (size: number) => {
                  bytes += size;
                  transferred += size;
                  onProgress(transferred);
                };
                const primary = asset.file === onnxLibrary ? onnxMirror : asset.url;
                try {
                  await downloadAsset(asset, primary, path, transferSignal, onChunk);
                } catch (error) {
                  transferSignal.throwIfAborted();
                  const retryable =
                    error instanceof TypeError ||
                    (error instanceof Error &&
                      ['embedding_download_stalled', 'embedding_download_transient'].includes(
                        error.message,
                      ));
                  if (primary === asset.url && !retryable) throw error;
                  await removePrivateFile(path);
                  transferred -= bytes;
                  bytes = 0;
                  onProgress(transferred);
                  await downloadAsset(asset, asset.url, path, transferSignal, onChunk);
                }
              }
            } catch (error) {
              failed.abort(error);
              throw error;
            }
          }),
        );
        transferSignal.throwIfAborted();
        for (const [file, contents] of Object.entries(metadata))
          await writePrivateTextFile(join(stage, file), contents);
        await writePrivateTextFile(
          join(stage, 'model/MODEL-NOTICE.txt'),
          await readPackageText(new URL('./embedding-model-notice.txt', import.meta.url)),
        );
        signal.throwIfAborted();
      });
    },
  };
}
