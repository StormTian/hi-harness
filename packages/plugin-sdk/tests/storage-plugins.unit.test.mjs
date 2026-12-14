import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ApplicationError } from '@hi-harness/contracts';
import { createPluginRegistry, loadInstalledPlugins } from '../dist/index.js';

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hh-e7-storage-plugins-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('Task E7: Storage plugin loading (kind="storage")', () => {
  it('loads storageFormat and create() storage plugins and registers them in PluginRegistry', async () => {
    await withTempDir(async (dir) => {
      await writeFile(
        path.join(dir, 'sqlite-v2-plugin.mjs'),
        `export const storagePlugin = {
          manifest: {
            id: 'storage-sqlite-v2',
            kind: 'storage',
            version: '1.0.0',
            contractVersion: 1,
            implementation: 'implemented',
          },
          storageFormat: {
            format: 'sqlite',
            formatVersion: 2,
            displayName: 'SQLite v2',
            factory: { async open(ctx) { return { id: ctx.instanceId }; } },
          },
        };\n`,
      );

      await writeFile(
        path.join(dir, 'custom-storage-plugin.mjs'),
        `export const createPlugin = {
          manifest: {
            id: 'storage-custom',
            kind: 'storage',
            version: '1.0.0',
            contractVersion: 1,
            implementation: 'implemented',
          },
          async create() {
            return {
              format: 'custom-kv',
              formatVersion: 1,
              displayName: 'Custom KV',
              factory: { async open(ctx) { return { id: ctx.instanceId }; } },
            };
          },
        };\n`,
      );

      const catalogPath = path.join(dir, 'plugins.json');
      await writeFile(
        catalogPath,
        JSON.stringify({
          version: 1,
          plugins: [
            {
              manifest: {
                id: 'storage-sqlite-v2',
                kind: 'storage',
                version: '1.0.0',
                contractVersion: 1,
                implementation: 'implemented',
              },
              module: './sqlite-v2-plugin.mjs',
              export: 'storagePlugin',
            },
            {
              manifest: {
                id: 'storage-custom',
                kind: 'storage',
                version: '1.0.0',
                contractVersion: 1,
                implementation: 'implemented',
              },
              module: './custom-storage-plugin.mjs',
              export: 'createPlugin',
            },
          ],
        }),
      );

      const installed = await loadInstalledPlugins(catalogPath, () => {
        throw new Error('unexpected package resolution');
      });
      const registry = createPluginRegistry();
      installed.register(registry);

      const registrations = await installed.storages();
      assert.equal(registrations.length, 2);
      assert.equal(registrations[0].manifest.kind, 'storage');
      assert.equal(registrations[0].storageFormat.format, 'sqlite');
      assert.equal(registrations[0].storageFormat.formatVersion, 2);
      assert.equal(registrations[1].storageFormat.format, 'custom-kv');
      assert.equal(registrations[1].storageFormat.formatVersion, 1);

      const catalog = registry.list();
      assert.equal(catalog.length, 2);
      assert.equal(catalog[0].installation?.state, 'loaded');
      assert.equal(catalog[1].installation?.state, 'loaded');
    });
  });

  it('fails closed on broken, malformed, unsupported-contract, or duplicate storage plugins', async () => {
    await withTempDir(async (dir) => {
      // 1. Missing module fails closed (never silently returns []).
      const brokenCatalog = path.join(dir, 'broken.json');
      await writeFile(
        brokenCatalog,
        JSON.stringify({
          version: 1,
          plugins: [
            {
              manifest: {
                id: 'storage-broken',
                kind: 'storage',
                version: '1.0.0',
                contractVersion: 1,
                implementation: 'implemented',
              },
              module: './does-not-exist.mjs',
              export: 'storagePlugin',
            },
          ],
        }),
      );
      const brokenInstalled = await loadInstalledPlugins(brokenCatalog, () => {
        throw new Error('unexpected');
      });
      await assert.rejects(
        () => brokenInstalled.storages(),
        (err) => err instanceof ApplicationError && err.code === 'unavailable',
      );

      // 2. Unsupported contractVersion fails closed.
      const badContractCatalog = path.join(dir, 'bad-contract.json');
      await writeFile(
        badContractCatalog,
        JSON.stringify({
          version: 1,
          plugins: [
            {
              manifest: {
                id: 'storage-v99',
                kind: 'storage',
                version: '1.0.0',
                contractVersion: 99,
                implementation: 'implemented',
              },
              module: './does-not-exist.mjs',
              export: 'storagePlugin',
            },
          ],
        }),
      );
      const badContractInstalled = await loadInstalledPlugins(badContractCatalog, () => {
        throw new Error('unexpected');
      });
      await assert.rejects(
        () => badContractInstalled.storages(),
        (err) => err instanceof ApplicationError && err.code === 'unavailable',
      );

      // 3. Duplicate (format, formatVersion) fails closed with conflict.
      await writeFile(
        path.join(dir, 'dup-a.mjs'),
        `export const plugin = {
          manifest: { id: 'storage-dup-a', kind: 'storage', version: '1.0.0', contractVersion: 1, implementation: 'implemented' },
          storageFormat: { format: 'sqlite', formatVersion: 2, factory: { async open() { return {}; } } },
        };\n`,
      );
      await writeFile(
        path.join(dir, 'dup-b.mjs'),
        `export const plugin = {
          manifest: { id: 'storage-dup-b', kind: 'storage', version: '1.0.0', contractVersion: 1, implementation: 'implemented' },
          storageFormat: { format: 'sqlite', formatVersion: 2, factory: { async open() { return {}; } } },
        };\n`,
      );
      const dupCatalog = path.join(dir, 'dup.json');
      await writeFile(
        dupCatalog,
        JSON.stringify({
          version: 1,
          plugins: [
            {
              manifest: {
                id: 'storage-dup-a',
                kind: 'storage',
                version: '1.0.0',
                contractVersion: 1,
                implementation: 'implemented',
              },
              module: './dup-a.mjs',
              export: 'plugin',
            },
            {
              manifest: {
                id: 'storage-dup-b',
                kind: 'storage',
                version: '1.0.0',
                contractVersion: 1,
                implementation: 'implemented',
              },
              module: './dup-b.mjs',
              export: 'plugin',
            },
          ],
        }),
      );
      const dupInstalled = await loadInstalledPlugins(dupCatalog, () => {
        throw new Error('unexpected');
      });
      await assert.rejects(
        () => dupInstalled.storages(),
        (err) => err instanceof ApplicationError && err.code === 'conflict',
      );
    });
  });
});
