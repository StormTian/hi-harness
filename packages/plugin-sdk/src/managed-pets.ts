import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { unzipSync, zipSync } from 'fflate';
import {
  listDirectories,
  localFileRevision,
  readLocalConfigText,
  readPrivateBytesFile,
  removePrivateFile,
  updatePrivateBytesFile,
} from '@hi-harness/fs';
import {
  ApplicationError,
  petManifestSchema,
  petZipMaxBytes,
  petAssetsMaxBytes,
  petGrids,
  type PetCatalogItem,
  type PetPluginManifest,
  type RequestContext,
} from '@hi-harness/contracts';
import { petContentDigest, validatePetAtlas, type PetCatalogPort } from './pets.js';

const legacyLimit = 12 * 1024 * 1024;
const idPattern = /^[a-z][a-z0-9-]{0,63}$/;
interface StoredPet {
  manifest: PetPluginManifest;
  png: string;
  sheets?: Record<string, string>;
}
function invalid(): never {
  throw new ApplicationError('invalid_request', 'Pet 包格式无效或超出限制');
}
function unpack(archive: Uint8Array) {
  try {
    if (!archive.length || archive.length > petZipMaxBytes) invalid();
    const bytes = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
    // The exchange format has a manifest and its declared images, no ZIP64, links, or directories.
    let end = bytes.length - 22;
    while (end >= Math.max(0, bytes.length - 65557) && bytes.readUInt32LE(end) !== 0x06054b50)
      end--;
    if (
      end < 0 ||
      end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length ||
      bytes.readUInt16LE(end + 4) !== 0 ||
      bytes.readUInt16LE(end + 6) !== 0 ||
      bytes.readUInt16LE(end + 8) !== bytes.readUInt16LE(end + 10) ||
      bytes.readUInt16LE(end + 10) < 2 ||
      bytes.readUInt16LE(end + 10) > 34
    )
      invalid();
    const count = bytes.readUInt16LE(end + 10);
    let imageBytes = 0;
    let offset = bytes.readUInt32LE(end + 16);
    if (offset + bytes.readUInt32LE(end + 12) !== end) invalid();
    const checks = new Map<string, number>();
    for (let i = 0; i < count; i++) {
      if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) invalid();
      const length = bytes.readUInt16LE(offset + 28);
      const name = bytes.toString('utf8', offset + 46, offset + 46 + length);
      const mode = bytes.readUInt32LE(offset + 38) >>> 16;
      if ((mode & 0xf000) !== 0 && (mode & 0xf000) !== 0x8000) invalid();
      if (
        checks.has(name) ||
        bytes.readUInt16LE(offset + 8) & 1 ||
        bytes.readUInt16LE(offset + 34) !== 0
      )
        invalid();
      if (name !== 'pet.json' && !/^assets\/[a-zA-Z0-9_-]+\.(?:png|svg|gif)$/.test(name)) invalid();
      const max = name === 'pet.json' ? 64 * 1024 : petAssetsMaxBytes;
      if (name !== 'pet.json') imageBytes += bytes.readUInt32LE(offset + 24);
      if (imageBytes > petAssetsMaxBytes || bytes.readUInt32LE(offset + 24) > max) invalid();
      checks.set(name, bytes.readUInt32LE(offset + 16));
      offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    }
    if (offset !== end || !checks.has('pet.json')) invalid();
    const files = unzipSync(bytes, {
      filter: (file) => {
        if (
          !checks.has(file.name) ||
          file.originalSize > (file.name === 'pet.json' ? 65536 : petAssetsMaxBytes)
        )
          invalid();
        return true;
      },
    });
    for (const [name, checksum] of checks)
      if (!files[name] || crc32(files[name]!) !== checksum) invalid();
    const manifest = petManifestSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files['pet.json'])),
    ) as PetPluginManifest;
    const grids = petGrids(manifest.pet);
    if (count !== grids.length + 1) invalid();
    const images: Record<string, Uint8Array> = {};
    for (const grid of grids) {
      if (!checks.has(grid.atlas)) invalid();
      const image = files[grid.atlas]!;
      validatePetAtlas(image, { ...manifest.pet, ...grid });
      images[grid.atlas] = image;
    }
    return { manifest, images };
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    invalid();
  }
}
function parse(text: string | undefined) {
  if (text === undefined) return null;
  const value = JSON.parse(text) as StoredPet | null;
  if (value === null) return null;
  value.manifest = petManifestSchema.parse(value.manifest) as PetPluginManifest;
  const images = storedImages(value);
  for (const grid of petGrids(value.manifest.pet))
    validatePetAtlas(images[grid.atlas]!, {
      ...value.manifest.pet,
      ...grid,
    });
  return { manifest: value.manifest, images };
}
function storedImage(value: StoredPet, path: string): string {
  return path === value.manifest.pet.atlas ? value.png : value.sheets![path]!;
}
function item({
  manifest,
  images,
}: {
  manifest: PetPluginManifest;
  images: Readonly<Record<string, Uint8Array>>;
}): PetCatalogItem {
  const files = petGrids(manifest.pet).map((grid) => ({
    path: grid.atlas,
    sha256: createHash('sha256').update(images[grid.atlas]!).digest('hex'),
  }));
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    ...(manifest.description ? { description: manifest.description } : {}),
    ...(manifest.localization ? { localization: manifest.localization } : {}),
    ...(manifest.translations ? { translations: manifest.translations } : {}),
    source: 'imported',
    status: 'available',
    definition: manifest.pet,
    files,
    contentDigest: petContentDigest(manifest, files),
  };
}
function storedImages(value: StoredPet) {
  return Object.fromEntries(
    petGrids(value.manifest.pet).map(({ atlas }) => [
      atlas,
      Buffer.from(storedImage(value, atlas), 'base64'),
    ]),
  );
}
/** Imported pets belong to the authenticated account, shared by that account's Agents. */
export function createManagedPets(builtin: PetCatalogPort, root: string): PetCatalogPort {
  // Cache only metadata, never ZIP bytes or decoded images.
  const catalogCache = new Map<string, { revision: string; item: PetCatalogItem | null }>();
  function remember(path: string, revision: string, item: PetCatalogItem | null) {
    if (!catalogCache.has(path) && catalogCache.size >= 64)
      catalogCache.delete(catalogCache.keys().next().value!);
    catalogCache.set(path, { revision, item });
    return item;
  }
  type Archive = NonNullable<Awaited<ReturnType<typeof readPrivateBytesFile>>>;
  function archiveItem(path: string, archive: Archive) {
    const cached = catalogCache.get(path);
    if (cached?.revision === archive.revision) return cached.item;
    return remember(
      path,
      archive.revision,
      archive.bytes.length ? item(unpack(archive.bytes)) : null,
    );
  }
  function directory(context?: RequestContext) {
    if (!context) throw new ApplicationError('unauthenticated', 'Account required');
    const key = createHash('sha256')
      .update(JSON.stringify([context.scope.tenantId, context.scope.accountId]))
      .digest('hex');
    return join(root, key);
  }
  function archivePath(context: RequestContext, id: string) {
    if (!idPattern.test(id)) invalid();
    return join(directory(context), id, 'pet.zip');
  }
  function legacyPath(context: RequestContext, id: string) {
    return join(directory(context), id, 'pet.json');
  }
  function readLegacy(context: RequestContext, id: string) {
    return readLocalConfigText(legacyPath(context, id), {
      optional: true,
      maxBytes: legacyLimit,
    }).then(parse);
  }
  async function readRecord(context: RequestContext, id: string, path: string) {
    const archive = await readPrivateBytesFile(path, petZipMaxBytes);
    if (archive) return { archive };
    const legacy = await readLegacy(context, id);
    if (legacy) return { legacy };
    // A concurrent migration can publish the ZIP and remove the JSON between the two reads.
    const published = await readPrivateBytesFile(path, petZipMaxBytes);
    return published ? { archive: published } : undefined;
  }
  async function readItem(context: RequestContext, id: string) {
    const path = archivePath(context, id);
    const cached = catalogCache.get(path);
    if (cached && cached.revision === (await localFileRevision(path))) return cached.item;
    const stored = await readRecord(context, id, path);
    if (!stored) return null;
    return stored.archive ? archiveItem(path, stored.archive) : item(stored.legacy);
  }
  async function existingItem(
    context: RequestContext,
    id: string,
    path: string,
    zip: Archive | undefined,
  ) {
    if (zip !== undefined) return archiveItem(path, zip);
    const legacy = await readLegacy(context, id);
    return legacy ? item(legacy) : null;
  }
  async function assertMutable(context: RequestContext, id: string) {
    if ((await builtin.catalog(context)).items.some((pet) => pet.id === id))
      throw new ApplicationError('conflict', '内置 Pet 不能被替换或删除，请使用新的 Pet ID');
  }
  return {
    async catalog(context) {
      const base = await builtin.catalog(context);
      const imported: PetCatalogItem[] = [];
      for (const id of await listDirectories(directory(context))) {
        if (!idPattern.test(id) || base.items.some((pet) => pet.id === id)) continue;
        const stored = await readItem(context!, id);
        if (stored) imported.push(stored);
      }
      const items = [...base.items, ...imported];
      return {
        ...base,
        items,
        revision: createHash('sha256')
          .update(JSON.stringify([base.revision, imported]))
          .digest('hex'),
      };
    },
    async readAsset(id, version, digest, asset, context) {
      const base = await builtin.catalog(context);
      if (base.items.some((pet) => pet.id === id))
        return builtin.readAsset(id, version, digest, asset, context);
      directory(context);
      const path = archivePath(context!, id);
      const record = await readRecord(context!, id, path);
      if (!record) throw new ApplicationError('not_found', 'Pet resource unavailable');
      const stored = record.archive ? archiveItem(path, record.archive) : item(record.legacy);
      const file = stored?.files.find((entry) => entry.path === asset);
      if (!stored || stored.version !== version || stored.contentDigest !== digest || !file)
        throw new ApplicationError('not_found', 'Pet resource unavailable');
      if (record.legacy) return record.legacy.images[asset]!;
      const bytes = unzipSync(record.archive.bytes, { filter: (entry) => entry.name === asset })[
        asset
      ];
      if (!bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) invalid();
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    inspectArchive,
    importArchive: installArchive,
    async remove(context, id, digest) {
      await assertMutable(context, id);
      const path = archivePath(context, id);
      const revision = await updatePrivateBytesFile(path, petZipMaxBytes, async (zip) => {
        const old = await existingItem(context, id, path, zip);
        if (!old || old.contentDigest !== digest)
          throw new ApplicationError('conflict', 'Pet 已变化，请刷新后再删除');
        // A published deletion also shadows a pre-upgrade JSON record.
        return new Uint8Array();
      });
      if (revision) remember(path, revision, null);
      await removePrivateFile(legacyPath(context, id));
    },
    exportArchive,
  };
  async function inspectArchive(context: RequestContext, zip: Uint8Array) {
    const value = unpack(zip);
    await assertMutable(context, value.manifest.id);
    return { item: item(value), images: value.images };
  }
  async function installArchive(
    context: RequestContext,
    zip: Uint8Array,
    expectedDigest: string | null,
  ) {
    const value = unpack(zip),
      next = item(value);
    await assertMutable(context, next.id);
    const path = archivePath(context, next.id);
    const revision = await updatePrivateBytesFile(path, petZipMaxBytes, async (current) => {
      const previous = (await existingItem(context, next.id, path, current))?.contentDigest ?? null;
      if (previous === next.contentDigest && current !== undefined) return undefined;
      if (previous !== next.contentDigest && previous !== expectedDigest)
        throw new ApplicationError('conflict', 'Pet 已变化，请刷新后确认替换');
      return zip;
    });
    if (revision) remember(path, revision, next);
    await removePrivateFile(legacyPath(context, next.id));
    return next;
  }
  async function exportArchive(context: RequestContext, id: string, digest: string) {
    const base = await builtin.catalog(context),
      built = base.items.find((pet) => pet.id === id);
    if (id === base.defaultPetId) throw new ApplicationError('forbidden', '默认 Pet 不支持导出');
    let manifest: PetPluginManifest;
    const images: Record<string, Uint8Array> = {};
    if (built) {
      if (!built.definition || built.status !== 'available' || built.contentDigest !== digest)
        throw new ApplicationError('conflict', 'Pet 已变化，请刷新');
      manifest = {
        id: built.id,
        name: built.name,
        version: built.version,
        kind: 'pet',
        contractVersion: 1,
        implementation: 'implemented',
        pet: built.definition,
        ...(built.translations ? { translations: built.translations } : {}),
        ...(built.description ? { description: built.description } : {}),
        ...(built.localization ? { localization: built.localization } : {}),
      };
      for (const file of built.files)
        images[file.path] = await builtin.readAsset(id, built.version, digest, file.path, context);
    } else {
      const path = archivePath(context, id);
      const record = await readRecord(context, id, path);
      if (record?.archive) {
        if (archiveItem(path, record.archive)?.contentDigest !== digest)
          throw new ApplicationError('conflict', 'Pet 已变化，请刷新');
        return record.archive.bytes;
      }
      if (!record?.legacy || item(record.legacy).contentDigest !== digest)
        throw new ApplicationError('conflict', 'Pet 已变化，请刷新');
      manifest = record.legacy.manifest;
      Object.assign(images, record.legacy.images);
    }
    return zipSync(
      { 'pet.json': Buffer.from(JSON.stringify(manifest, null, 2)), ...images },
      { level: 0 },
    );
  }
}
