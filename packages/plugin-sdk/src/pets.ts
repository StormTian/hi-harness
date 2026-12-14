import { createHash } from 'node:crypto';
import { inflateSync, crc32 } from 'node:zlib';
import { resolve } from 'node:path';
import { readPackageAsset } from '@hi-harness/fs';
import {
  ApplicationError,
  petAssetPathSchema,
  petAssetsMaxBytes,
  petManifestSchema,
  petGrids,
  type InstalledPetEntry,
  type PetCatalog,
  type PetCatalogItem,
  type PetDefinition,
  type PetPluginManifest,
  type RequestContext,
} from '@hi-harness/contracts';
import { z } from 'zod';
import { validatePetGif, validatePetSvg } from './pet-media.js';
import type { PluginRegistry } from './registry.js';

export interface PetCatalogPort {
  catalog(context?: RequestContext): PetCatalog | Promise<PetCatalog>;
  readAsset(
    id: string,
    version: string,
    digest: string,
    path: string,
    context?: RequestContext,
  ): Promise<Uint8Array>;
  inspectArchive?(
    context: RequestContext,
    zip: Uint8Array,
  ): Promise<{
    item: PetCatalogItem;
    images: Readonly<Record<string, Uint8Array>>;
  }>;
  importArchive?(
    context: RequestContext,
    zip: Uint8Array,
    expectedDigest: string | null,
  ): Promise<PetCatalogItem>;
  exportArchive?(context: RequestContext, id: string, digest: string): Promise<Uint8Array>;
  remove?(context: RequestContext, id: string, digest: string): Promise<void>;
}
export const installedPetSchema = z
  .strictObject({
    manifest: petManifestSchema,
    assets: z.string().min(1),
    files: z
      .array(
        z.strictObject({ path: petAssetPathSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
      )
      .min(1)
      .max(32),
    contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine((entry) => {
    const grids = petGrids(entry.manifest.pet as PetDefinition);
    return (
      entry.files.length === grids.length &&
      grids.every((g) => entry.files.some((f) => f.path === g.atlas))
    );
  });

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
export function petContentDigest(
  manifest: PetPluginManifest,
  files: InstalledPetEntry['files'],
): string {
  return createHash('sha256')
    .update(
      canonical({
        manifest,
        files: [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      }),
    )
    .digest('hex');
}
/** PNG v1: bounded, non-interlaced 8-bit RGB/RGBA. The native host also decodes before commit. */
export function validatePetAtlas(
  bytes: Uint8Array,
  definition: Pick<PetDefinition, 'columns' | 'rows' | 'frameWidth' | 'frameHeight'> & {
    atlas?: string;
    animated?: boolean;
  },
): void {
  if (definition.atlas?.endsWith('.svg'))
    return validatePetSvg(
      bytes,
      definition.columns * definition.frameWidth,
      definition.rows * definition.frameHeight,
    );
  if (definition.atlas?.endsWith('.gif'))
    return validatePetGif(
      bytes,
      definition.frameWidth,
      definition.frameHeight,
      definition.animated ? undefined : definition.columns,
      definition.rows,
    );
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = () => {
    throw new Error('Invalid Pet PNG');
  };
  if (
    data.length > petAssetsMaxBytes ||
    data.length < 45 ||
    !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    data.readUInt32BE(8) !== 13 ||
    data.toString('ascii', 12, 16) !== 'IHDR'
  )
    fail();
  const width = data.readUInt32BE(16),
    height = data.readUInt32BE(20),
    color = data[25];
  if (
    width !== definition.columns * definition.frameWidth ||
    height !== definition.rows * definition.frameHeight ||
    width * height > 16_000_000 ||
    data[24] !== 8 ||
    (color !== 2 && color !== 6) ||
    data[26] !== 0 ||
    data[27] !== 0 ||
    data[28] !== 0
  )
    fail();
  const chunks: Buffer[] = [];
  let offset = 8,
    ended = false;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset),
      kind = data.toString('ascii', offset + 4, offset + 8);
    if (length > data.length - offset - 12 || kind === 'acTL') fail();
    if (
      crc32(data.subarray(offset + 4, offset + 8 + length)) !==
      data.readUInt32BE(offset + 8 + length)
    )
      fail();
    if (kind === 'IHDR' && offset !== 8) fail();
    if (kind === 'IDAT') chunks.push(data.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
    if (kind === 'IEND') {
      ended = length === 0 && offset === data.length;
      break;
    }
  }
  if (!ended || !chunks.length) fail();
  const stride = width * (color === 6 ? 4 : 3) + 1;
  const pixels = inflateSync(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks), {
    maxOutputLength: stride * height,
  });
  if (pixels.length !== stride * height) fail();
  for (let row = 0; row < height; row++) if (pixels[row * stride]! > 4) fail();
}

export async function prepareInstalledPets(
  raw: readonly unknown[],
  directory: string,
  defaultPetId?: string,
) {
  const entries = new Map<string, InstalledPetEntry>();
  const items: PetCatalogItem[] = [];
  async function read(entry: InstalledPetEntry, path: string): Promise<Uint8Array> {
    const bytes = await readPackageAsset(resolve(directory, entry.assets), path);
    if (
      createHash('sha256').update(bytes).digest('hex') !==
      entry.files.find((f) => f.path === path)!.sha256
    )
      throw new Error('Pet integrity mismatch');
    validatePetAtlas(bytes, {
      ...entry.manifest.pet,
      ...petGrids(entry.manifest.pet).find((g) => g.atlas === path)!,
    });
    return bytes;
  }
  for (const value of raw) {
    // The catalog envelope has already validated these display fields and unique IDs.
    const input = value as InstalledPetEntry;
    const item: PetCatalogItem = {
      id: input.manifest.id,
      name: input.manifest.name,
      version: input.manifest.version,
      contentDigest: '',
      files: [],
      status: 'unavailable',
    };
    if (input.manifest.description) item.description = input.manifest.description;
    try {
      const entry = installedPetSchema.parse(value) as InstalledPetEntry;
      if (petContentDigest(entry.manifest, entry.files) !== entry.contentDigest)
        throw new Error('Pet manifest integrity mismatch');
      for (const file of entry.files) await read(entry, file.path);
      entries.set(item.id, entry);
      Object.assign(item, {
        contentDigest: entry.contentDigest,
        definition: entry.manifest.pet,
        ...(entry.manifest.localization ? { localization: entry.manifest.localization } : {}),
        ...(entry.manifest.translations ? { translations: entry.manifest.translations } : {}),
        files: entry.files,
        status: 'available',
      });
    } catch {
      item.reason = 'Pet 包不完整或不兼容，请检查安装后重启服务。';
    }
    items.push(item);
  }
  if ((items.length > 0 && !defaultPetId) || (defaultPetId && !entries.has(defaultPetId)))
    throw new Error('Distribution default Pet must be installed and valid');
  return {
    register(registry: PluginRegistry) {
      for (const value of raw) {
        const entry = value as InstalledPetEntry;
        registry.register({
          manifest: entry.manifest,
          installation: () =>
            entries.has(entry.manifest.id)
              ? { state: 'loaded' }
              : { state: 'error', error: 'Pet package unavailable or incompatible' },
        });
      }
    },
    port(registry: PluginRegistry): PetCatalogPort {
      if (defaultPetId && registry.policy(defaultPetId)?.enabled === false)
        throw new Error('Distribution default Pet cannot be disabled');
      function catalog(): PetCatalog {
        const visible = items.map((item) =>
          registry.policy(item.id)?.enabled === false
            ? {
                ...item,
                definition: undefined,
                files: [],
                status: 'unavailable',
                reason: '此 Pet 已被发行配置禁用。',
              }
            : item,
        );
        // JSON omits undefined; no filesystem locations or module names cross this port.
        const safe = JSON.parse(JSON.stringify(visible)) as PetCatalogItem[];
        return {
          petApiVersion: 1,
          defaultPetId: defaultPetId ?? null,
          revision: createHash('sha256')
            .update(canonical({ defaultPetId: defaultPetId ?? null, items: safe }))
            .digest('hex'),
          items: safe,
        };
      }
      return {
        catalog,
        async readAsset(id, version, digest, path) {
          const entry = entries.get(id);
          if (
            !entry ||
            items.find((item) => item.id === id)?.status !== 'available' ||
            registry.policy(id)?.enabled === false ||
            entry.manifest.version !== version ||
            entry.contentDigest !== digest ||
            !entry.files.some((f) => f.path === path)
          )
            throw new ApplicationError('not_found', 'Pet resource unavailable');
          try {
            return await read(entry, path);
          } catch {
            const item = items.find((item) => item.id === id)!;
            item.status = 'unavailable';
            item.reason = 'Pet 素材校验失败，请重新安装。';
            delete item.definition;
            item.files = [];
            throw new ApplicationError('unavailable', 'Pet resource integrity check failed');
          }
        },
      };
    },
  };
}
