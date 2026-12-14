import { AsyncLocalStorage } from 'node:async_hooks';
import { observePreparation } from '@hi-harness/observability';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import {
  fileModifiedAt,
  isVisibleDirectoryName,
  listDirectories,
  localFileRevision,
  readOptionalTextFile,
  readOptionalTextFilePrefix,
  removeDirectory,
  resolveWorkspaceFile,
  syncDirectoryCopies,
  updatePrivateTextFile,
  WorkspaceReadError,
  writePrivateTextFile,
} from '@hi-harness/fs';

export interface Skill {
  name: string;
  description: string;
  /** Absolute directory holding SKILL.md. */
  directory: string;
  source: string;
  updatedAt: string;
  /** Digest of SKILL.md, independent of file timestamps. */
  contentHash: string;
}

/** Skills shipped with the product; preferred over workspace skills with the same name. */
export let builtinSkillsRoot = fileURLToPath(new URL('../builtin/', import.meta.url));
/** Select the trusted distribution's bundled directory before serving requests. */
export interface SyncedSkillSource {
  id: string;
  directory: string;
  manifestFile: string;
  displayNames(filename: string): Promise<Map<string, string>>;
}

let syncedSource: SyncedSkillSource | undefined;
export function useBuiltinSkillsRoot(directory: string, source?: SyncedSkillSource) {
  builtinSkillsRoot = directory;
  syncedSource = source;
  builtinCatalog = undefined;
  catalogCache.clear();
  enabledCache.clear();
}
const name = /^[a-z0-9][a-z0-9-]{0,63}$/;

function sourceRoot(workspace: string, source: string) {
  if (source === 'builtin') return builtinSkillsRoot;
  if (source === 'workspace') return path.join(workspace, 'skills');
  if (syncedSource && source === syncedSource.id)
    return path.join(workspace, syncedSource.directory);
  throw new SkillError('skill_not_found');
}

/** `<workspace>/skills/<name>/SKILL.md` plus built-in skills, sorted by name. */
export async function listSkills(workspace: string): Promise<Skill[]> {
  return listManagedSkills(workspace);
}

async function listManagedSkills(
  workspace: string,
  names?: ReadonlySet<string>,
  disabled?: ReadonlySet<string>,
): Promise<Skill[]> {
  const found = new Map<string, Skill>();
  const layers = await Promise.all([
    syncedSource
      ? scan(sourceRoot(workspace, syncedSource.id), syncedSource.id, names, disabled)
      : [],
    scan(path.join(workspace, 'skills'), 'workspace', names, disabled),
    scan(builtinSkillsRoot, 'builtin', names, disabled),
  ]);
  for (const skill of layers.flat()) found.set(skill.name, skill);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function scan(
  root: string,
  source: Skill['source'],
  names?: ReadonlySet<string>,
  disabled?: ReadonlySet<string>,
): Promise<Skill[]> {
  return observePreparation('skills.scan_' + source, async () => {
    const entries = (await listDirectories(root)).filter(
      (entry) =>
        (!names || names.has(entry)) &&
        !disabled?.has(entry) &&
        (source === syncedSource?.id ? isVisibleDirectoryName(entry) : name.test(entry)),
    );
    const skills: Skill[] = [];
    // Bound filesystem fan-out per root. Promise.all preserves the directory order.
    const batchSize = 8;
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      const batch = await Promise.all(
        entries.slice(offset, offset + batchSize).map(async (entry) => {
          const directory = path.join(root, entry);
          const file = path.join(directory, 'SKILL.md');
          const text = await readOptionalTextFile(file);
          if (text === null) return undefined;
          const meta = frontmatter(text);
          if (
            !meta ||
            (source !== syncedSource?.id && meta['name'] !== entry) ||
            !meta['description']
          )
            return undefined;
          const modified = await fileModifiedAt(file);
          if (!modified) return undefined;
          return {
            name: entry,
            description: meta['description'],
            directory,
            source,
            contentHash: createHash('sha256').update(text).digest('hex'),
            updatedAt: modified.toISOString(),
          };
        }),
      );
      for (const skill of batch) if (skill) skills.push(skill);
    }
    return skills;
  });
}

const enabledSkillSnapshot = new AsyncLocalStorage<{
  skills: Map<string, Promise<Skill[]>>;
  remainingMs: number;
}>();

// Only foreground skill waits consume the turn budget. Background copies keep their lock until done.
async function waitForSkills<T>(pending: Promise<T>): Promise<T> {
  const snapshot = enabledSkillSnapshot.getStore();
  if (!snapshot) return pending;
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Skill preparation exceeded 5 seconds')),
          snapshot.remainingMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    snapshot.remainingMs = Math.max(0, snapshot.remainingMs - (performance.now() - started));
  }
}

/** Reuse discovery between prompt composition and native placement within one compilation. */
export function withEnabledSkillSnapshot<Args extends unknown[], Result>(
  compile: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return (...args) =>
    enabledSkillSnapshot.run({ skills: new Map(), remainingMs: 5000 }, () => compile(...args));
}

/**
 * Skills the user has not turned off. `<workspace>/skills.json` holds `{ "disabled": [names] }`;
 * without it every skill is on, so existing workspaces keep working unchanged.
 */
export async function enabledSkills(
  workspace: string,
  additionalWorkspace?: string,
): Promise<Skill[]> {
  const snapshot = enabledSkillSnapshot.getStore();
  if (!snapshot) return cachedEnabledSkills(workspace, additionalWorkspace);
  const key = JSON.stringify([workspace, additionalWorkspace]);
  const pending = snapshot.skills.get(key);
  if (pending) return pending;
  const discovery = waitForSkills(cachedEnabledSkills(workspace, additionalWorkspace));
  snapshot.skills.set(key, discovery);
  return discovery;
}

/**
 * Enabled skills change only through hi harness: switches, install, delete and source sync refresh this
 * cache, so a turn reuses the last discovery without touching files. A refresh keeps serving the
 * previous result until the new one is ready and coalesces bursts into one rescan per workspace.
 * Edits made outside hi harness apply after restart.
 */
interface EnabledEntry {
  current: Promise<Skill[]>;
  refreshing?: Promise<void> | undefined;
  again?: boolean;
}
const enabledCache = new Map<string, Map<string | undefined, EnabledEntry>>();

function cachedEnabledSkills(workspace: string, additionalWorkspace?: string): Promise<Skill[]> {
  let entries = enabledCache.get(workspace);
  const cached = entries?.get(additionalWorkspace);
  if (cached) return cached.current;
  if (!entries) enabledCache.set(workspace, (entries = new Map()));
  const entry: EnabledEntry = { current: discoverEnabledSkills(workspace, additionalWorkspace) };
  entries.set(additionalWorkspace, entry);
  entry.current.catch(() => {
    if (entries.get(additionalWorkspace) === entry) entries.delete(additionalWorkspace);
  });
  return entry.current;
}

function refreshEntry(
  workspace: string,
  additionalWorkspace: string | undefined,
  entry: EnabledEntry,
) {
  if (entry.refreshing) {
    entry.again = true;
    return entry.refreshing;
  }
  entry.refreshing = (async () => {
    do {
      entry.again = false;
      const next = discoverEnabledSkills(workspace, additionalWorkspace);
      try {
        await next;
        entry.current = next;
      } catch (error) {
        // Keep nothing stale after a failed rescan; the next turn scans again.
        enabledCache.get(workspace)?.delete(additionalWorkspace);
        console.warn(`Skill refresh for ${workspace} failed:`, error);
        return;
      }
    } while (entry.again);
  })().finally(() => {
    entry.refreshing = undefined;
  });
  return entry.refreshing;
}

/** Rescan the cached inventories of a PA workspace; turns keep the previous one meanwhile. */
function refreshEnabledSkills(workspace: string): Promise<void> {
  const entries = enabledCache.get(workspace);
  if (!entries) return Promise.resolve();
  return Promise.all(
    [...entries].map(([additional, entry]) => refreshEntry(workspace, additional, entry)),
  ).then(() => undefined);
}

/** Refresh cached skill state after hi harness changed a PA workspace outside this module. */
export async function invalidateSkillCache(workspace: string): Promise<void> {
  catalogCache.delete(workspace);
  await refreshEnabledSkills(workspace);
}

/** Refresh every cached inventory that includes `additionalWorkspace`, e.g. after a CLI install. */
export async function invalidateAdditionalSkills(additionalWorkspace: string): Promise<void> {
  await Promise.all(
    [...enabledCache].flatMap(([workspace, entries]) => {
      const entry = entries.get(additionalWorkspace);
      return entry ? [refreshEntry(workspace, additionalWorkspace, entry)] : [];
    }),
  );
}

async function discoverEnabledSkills(
  workspace: string,
  additionalWorkspace?: string,
): Promise<Skill[]> {
  const disabled = new Set(
    await observePreparation('skills.read_disabled', () => disabledSkills(workspace)),
  );
  const [skills, additional] = await Promise.all([
    listManagedSkills(workspace, undefined, disabled),
    additionalWorkspace
      ? observePreparation('skills.scan_additional', () =>
          scan(path.join(additionalWorkspace, 'skills'), 'workspace', undefined, disabled),
        )
      : [],
  ]);
  // Built-ins and this profile's trusted shared catalog take precedence over PA copies.
  const selected = new Map(skills.map((skill) => [skill.name, skill]));
  for (const skill of additional) {
    if (selected.get(skill.name)?.source !== 'builtin') selected.set(skill.name, skill);
  }
  return [...selected.values()];
}

async function disabledSkills(workspace: string): Promise<string[]> {
  return parseDisabled(await readOptionalTextFile(path.join(workspace, 'skills.json')));
}

function parseDisabled(text: string | null | undefined): string[] {
  const disabled = text == null ? [] : (JSON.parse(text) as { disabled?: unknown }).disabled;
  if (!Array.isArray(disabled) || disabled.some((item) => typeof item !== 'string'))
    throw new Error('Invalid skills.json');
  return disabled as string[];
}

export interface SkillSummary {
  name: string;
  /** 技能设置页使用的展示名；操作仍通过 name 标识技能。 */
  displayName?: string;
  description: string;
  source: Skill['source'];
  enabled: boolean;
  /** A built-in skill replaced by a workspace skill of the same name. */
  overridden?: boolean;
}

type CatalogItem = Omit<SkillSummary, 'enabled'>;
const catalogLifetimeMs = 60_000;
const maxCatalogs = 32;
const catalogCache = new Map<
  string,
  { validUntil: number; items: Promise<CatalogItem[]>; manifestRevision: string | null }
>();
let builtinCatalog: Promise<CatalogItem[]> | undefined;

function invalidateSkillSummaries(workspace: string): Promise<void> {
  catalogCache.delete(workspace);
  return refreshEnabledSkills(workspace);
}

async function cachedCatalog(workspace: string): Promise<CatalogItem[]> {
  const manifestFile =
    syncedSource && path.join(workspace, syncedSource.directory, syncedSource.manifestFile);
  const manifestRevision = manifestFile ? await localFileRevision(manifestFile) : null;
  const cached = catalogCache.get(workspace);
  if (cached && cached.validUntil > Date.now() && cached.manifestRevision === manifestRevision) {
    catalogCache.delete(workspace);
    catalogCache.set(workspace, cached);
    return cached.items;
  }
  catalogCache.delete(workspace);
  const entry = {
    validUntil: Infinity,
    manifestRevision,
    items: buildCatalog(workspace, manifestFile).then(
      (items) => {
        entry.validUntil = Date.now() + catalogLifetimeMs;
        return items;
      },
      (error: unknown) => {
        if (catalogCache.get(workspace) === entry) catalogCache.delete(workspace);
        throw error;
      },
    ),
  };
  catalogCache.set(workspace, entry);
  if (catalogCache.size > maxCatalogs) catalogCache.delete(catalogCache.keys().next().value!);
  return entry.items;
}

async function scanCatalog(root: string, source: Skill['source']): Promise<CatalogItem[]> {
  const entries = (await listDirectories(root)).filter((entry) =>
    source === syncedSource?.id ? isVisibleDirectoryName(entry) : name.test(entry),
  );
  const items: CatalogItem[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, entries.length) }, async () => {
      while (next < entries.length) {
        const name = entries[next++]!;
        const file = path.join(root, name, 'SKILL.md');
        const header = await readOptionalTextFilePrefix(file, 8192);
        if (header === null) continue;
        let meta = frontmatter(header);
        if (!meta && header.trimStart().startsWith('---')) {
          const extended = await readOptionalTextFilePrefix(file, 65_536);
          if (extended !== null) meta = frontmatter(extended);
        }
        if (meta && (source === syncedSource?.id || meta['name'] === name) && meta['description'])
          items.push({ name, description: meta['description'], source });
      }
    }),
  );
  return items;
}

async function buildCatalog(
  workspace: string,
  manifestFile: string | undefined,
): Promise<CatalogItem[]> {
  builtinCatalog ??= scanCatalog(builtinSkillsRoot, 'builtin').catch((error: unknown) => {
    builtinCatalog = undefined;
    throw error;
  });
  const [builtin, synced, personal, names] = await Promise.all([
    builtinCatalog,
    syncedSource ? scanCatalog(sourceRoot(workspace, syncedSource.id), syncedSource.id) : [],
    scanCatalog(path.join(workspace, 'skills'), 'workspace'),
    manifestFile && syncedSource
      ? syncedSource.displayNames(manifestFile)
      : new Map<string, string>(),
  ]);
  const active = new Map<string, CatalogItem>();
  const all = [...synced, ...personal, ...builtin];
  for (const item of all) active.set(item.name, item);
  return all
    .map((item) => {
      const displayName = item.source === syncedSource?.id ? names.get(item.name) : undefined;
      const annotated = displayName ? { ...item, displayName } : item;
      return active.get(item.name) === item ? annotated : { ...annotated, overridden: true };
    })
    .sort(
      (first, second) =>
        first.name.localeCompare(second.name) || first.source.localeCompare(second.source),
    );
}

export async function skillSummaries(workspace: string): Promise<SkillSummary[]> {
  const [catalog, disabled] = await Promise.all([
    cachedCatalog(workspace),
    disabledSkills(workspace),
  ]);
  const disabledNames = new Set(disabled);
  return catalog.map((item) => ({
    ...item,
    enabled: !item.overridden && !disabledNames.has(item.name),
  }));
}

export async function prewarmSkillCatalog(workspace: string): Promise<void> {
  await Promise.all([cachedCatalog(workspace), cachedEnabledSkills(workspace)]);
}

export async function setSkillEnabled(
  workspace: string,
  skill: string,
  enabled: boolean,
): Promise<void> {
  if (!(await listSkills(workspace)).some((item) => item.name === skill))
    throw new SkillError('skill_not_found');
  await updateDisabled(workspace, (disabled) => {
    if (enabled) disabled.delete(skill);
    else disabled.add(skill);
  });
}

export async function disableSkills(workspace: string, names: readonly string[]): Promise<void> {
  await updateDisabled(workspace, (disabled) => {
    for (const name of names) disabled.add(name);
  });
}

/** 为更名与新增技能设置开关，返回本次目录发布失败时的撤销操作。 */
export async function remapSkillPreferences(
  workspace: string,
  renames: ReadonlyMap<string, string>,
  added: readonly string[] = [],
  enable: readonly string[] = [],
): Promise<void | (() => Promise<void>)> {
  if (!renames.size && !added.length && !enable.length) return;
  const previousStates = new Map<string, boolean>();
  await updateDisabled(workspace, (disabled) => {
    const original = new Set(disabled);
    for (const [previous, next] of renames) {
      if (original.has(previous)) disabled.add(next);
      else disabled.delete(next);
    }
    for (const name of added) disabled.add(name);
    for (const name of enable) disabled.delete(name);
    for (const name of [...renames.values(), ...added, ...enable]) {
      if (original.has(name) !== disabled.has(name)) previousStates.set(name, original.has(name));
    }
  });
  if (!previousStates.size) return;
  return () =>
    updateDisabled(workspace, (disabled) => {
      for (const [name, wasDisabled] of previousStates) {
        if (wasDisabled) disabled.add(name);
        else disabled.delete(name);
      }
    });
}

async function updateDisabled(workspace: string, update: (disabled: Set<string>) => void) {
  try {
    await updatePrivateTextFile(path.join(workspace, 'skills.json'), (current) => {
      const disabled = new Set(parseDisabled(current));
      update(disabled);
      return JSON.stringify({ disabled: [...disabled].sort() }, null, 2) + '\n';
    });
  } finally {
    await refreshEnabledSkills(workspace);
  }
}

/**
 * Install a skill package into `<workspace>/skills/<name>/`, replacing a previous copy.
 * The name comes from the SKILL.md frontmatter; files are relative text files.
 */
export async function installSkill(
  workspace: string,
  files: readonly { path: string; text: string }[],
): Promise<Skill> {
  for (const file of files) checkRelative(file.path);
  if (new Set(files.map((file) => file.path)).size !== files.length)
    throw new SkillError('invalid_package');
  const main = files.find((file) => file.path === 'SKILL.md');
  const meta = main && frontmatter(main.text);
  if (!meta?.['name'] || !name.test(meta['name']) || !meta['description'])
    throw new SkillError('invalid_package');
  const directory = path.join(workspace, 'skills', meta['name']);
  try {
    await removeDirectory(directory);
    for (const file of files)
      await writePrivateTextFile(path.join(directory, ...file.path.split('/')), file.text);
  } finally {
    await invalidateSkillSummaries(workspace);
  }
  return (await scan(path.join(workspace, 'skills'), 'workspace')).find(
    (skill) => skill.name === meta['name'],
  )!;
}

/** Remove a workspace or synced skill and its on/off entry; built-in skills cannot be removed. */
export async function deleteSkill(
  workspace: string,
  skill: string,
  source?: string,
): Promise<void> {
  // With a source, target that layer even when another layer of the same name is active.
  if (source === 'builtin') throw new SkillError('skill_not_found');
  const candidates =
    source !== undefined
      ? await scan(sourceRoot(workspace, source), source)
      : [
          ...(await scan(sourceRoot(workspace, 'workspace'), 'workspace')),
          ...(syncedSource
            ? await scan(sourceRoot(workspace, syncedSource.id), syncedSource.id)
            : []),
        ];
  const found = candidates.find((item) => item.name === skill && item.source !== 'builtin');
  if (!found) throw new SkillError('skill_not_found');
  try {
    await removeDirectory(found.directory);
  } finally {
    await invalidateSkillSummaries(workspace);
  }
  if ((await listSkills(workspace)).some((item) => item.name === skill)) return;
  await updateDisabled(workspace, (disabled) => {
    disabled.delete(skill);
  });
}

/** Read a hi harness skill by name or a native skill by its absolute SKILL.md path. */
interface SkillReadOptions {
  includeDisabled?: boolean;
  source?: Skill['source'];
  externalRoots?: readonly string[];
  additionalWorkspace?: string;
}

export async function readSkillFile(
  workspace: string,
  skill: string,
  file = 'SKILL.md',
  options: SkillReadOptions = {},
): Promise<string> {
  return (await readSkillDocument(workspace, skill, file, options)).content;
}

export async function readSkillDocument(
  workspace: string,
  skill: string,
  file = 'SKILL.md',
  {
    includeDisabled = false,
    source,
    additionalWorkspace,
    externalRoots = [
      path.join(homedir(), '.agents/skills'),
      path.join(homedir(), '.codex/skills'),
      path.join(homedir(), '.codex/skills/.system'),
    ],
  }: SkillReadOptions = {},
): Promise<{ content: string; skillRoot: string }> {
  const relativeParts = checkReadableRelative(file);
  const disabled = includeDisabled ? [] : await disabledSkills(workspace);
  if (disabled.includes(skill)) throw new SkillError('skill_not_found');
  const candidates =
    source !== undefined
      ? await scan(sourceRoot(workspace, source), source)
      : includeDisabled
        ? await listSkills(workspace)
        : await enabledSkills(workspace, additionalWorkspace);
  const found = candidates.find((item) => item.name === skill);
  if (source && !found) throw new SkillError('skill_not_found');
  let directory = found?.directory;
  if (!directory) {
    if (path.isAbsolute(skill) && path.basename(skill) !== 'SKILL.md')
      throw new SkillError('invalid_path');
    const candidates = path.isAbsolute(skill)
      ? [skill]
      : name.test(skill)
        ? externalRoots.map((root) => path.join(root, skill, 'SKILL.md'))
        : [];
    for (const candidate of candidates) {
      const main = await readOptionalTextFile(candidate);
      const metadata = main === null ? undefined : frontmatter(main);
      if (!metadata?.['name'] || !metadata['description']) continue;
      if (disabled.includes(metadata['name'])) throw new SkillError('skill_not_found');
      directory = path.dirname(candidate);
      break;
    }
  }
  if (!directory) throw new SkillError('skill_not_found');
  const skillRoot = path.resolve(directory);
  let target: string;
  try {
    target = await resolveWorkspaceFile(skillRoot, path.join(...relativeParts));
  } catch (error) {
    if (error instanceof WorkspaceReadError) {
      throw new SkillError(error.code === 'not_found' ? 'file_not_found' : 'invalid_path');
    }
    throw error;
  }
  const text = await readOptionalTextFile(target);
  if (text === null) throw new SkillError('file_not_found');
  if (path.dirname(skillRoot) === path.resolve(workspace, 'skills')) {
    console.info('skill.workspace_read', {
      name: path.basename(directory),
      path: file,
      reason: source
        ? 'selected_source'
        : path.isAbsolute(skill)
          ? 'explicit_path'
          : 'workspace_fallback',
    });
  }
  return { content: text, skillRoot };
}

// Older hosts populated a native discovery directory. Only remove entries owned by their manifest.
const legacyCleanup = new Map<string, Promise<void>>();
export async function cleanLegacySkillCopies(target: string): Promise<void> {
  let pending = legacyCleanup.get(target);
  if (!pending) {
    pending = (async () => {
      if (await readOptionalTextFile(target + '.manifest.json')) {
        await syncDirectoryCopies(target, [], undefined, true).done;
      }
    })();
    legacyCleanup.set(target, pending);
    pending.catch(() => legacyCleanup.delete(target));
  }
  await waitForSkills(pending);
}

interface Placement {
  key: string;
  ready: Promise<void>;
  running: boolean;
  /** The newest set requested while this one ran; placed once it settles. */
  queued?: { key: string; sources: readonly PlacementSource[] };
}
type PlacementSource = readonly [string, string, string, boolean];
const placements = new Map<string, Placement>();

/**
 * Keep `target` holding copies of the given skills, one `<name>/` directory each. Resolves once
 * removed skills are gone and built-in skills are in place; other skills are copied in the
 * background, only when changed. A request made while a placement runs never waits for it: the
 * newest such request is placed right after, and the current copies serve until then.
 */
export function placeSkills(target: string, skills: readonly Skill[]): Promise<void> {
  const sources = skills.map(
    (skill) =>
      [
        skill.name,
        skill.directory,
        `${skill.directory}\0${skill.contentHash}\0${skill.updatedAt}`,
        skill.source === 'builtin',
      ] as const,
  );
  const key = JSON.stringify(sources);
  const current = placements.get(target);
  if (current?.key === key) return observePreparation('placement.reuse', () => current.ready);
  if (current?.running) {
    current.queued = { key, sources };
    return observePreparation('placement.wait_existing', () => current.ready);
  }
  return startPlacement(target, key, sources).ready;
}

function startPlacement(
  target: string,
  key: string,
  sources: readonly PlacementSource[],
): Placement {
  const started = Date.now();
  const { ready, done } = syncDirectoryCopies(target, sources, (stage, work, counts) =>
    observePreparation('placement.' + stage, work, counts),
  );
  const placement: Placement = { key, ready, running: true };
  placements.set(target, placement);
  ready.catch(() => undefined);
  done.then(
    () => {
      placement.running = false;
      const elapsed = Date.now() - started;
      if (elapsed > 1_000) console.warn(`Skill placement for ${target} took ${elapsed}ms`);
    },
    (error: unknown) => {
      placement.running = false;
      if (placements.get(target) === placement) placements.delete(target);
      console.warn(`Skill placement for ${target} failed:`, error);
    },
  );
  void done
    .catch(() => undefined)
    .then(() => {
      const queued = placement.queued;
      if (queued && queued.key !== placement.key)
        startPlacement(target, queued.key, queued.sources);
    });
  return placement;
}

export class SkillError extends Error {
  constructor(
    readonly code: 'skill_not_found' | 'invalid_path' | 'file_not_found' | 'invalid_package',
  ) {
    super(code);
  }
}

function checkRelative(file: string): void {
  const parts = file.split('/');
  if (!/^[\w./-]+$/.test(file) || parts.some((part) => !part || part === '.' || part === '..'))
    throw new SkillError('invalid_path');
}

/**
 * Allow Unicode and space-containing relative paths when reading existing skill files.
 * Rejects `:` across all platforms to block Windows drive-relative paths and NTFS ADS.
 */
function checkReadableRelative(file: string): string[] {
  if (!file || /[\\:\p{Cc}]/u.test(file) || path.isAbsolute(file))
    throw new SkillError('invalid_path');
  const parts = file.split('/');
  if (
    parts.some((part) => {
      const trimmed = part.trim();
      return !trimmed || trimmed === '.' || trimmed === '..';
    })
  )
    throw new SkillError('invalid_path');
  return parts;
}

/** 兼容已有的单行字段，多行描述按 YAML 的折叠、换行和引号规则读取。 */
function frontmatter(text: string): Record<string, string> | undefined {
  const match = /^\uFEFF?(?:[ \t]*\r?\n)*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(
    text,
  );
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  // 保留字段末尾的换行，让 YAML 自行区分 |、|- 和 |+。
  for (const field of (match[1] + '\n').split(/(?<=\n)(?=\S)/)) {
    const pair = /^([a-zA-Z][\w-]*):[ \t]*(.*)/.exec(field);
    if (!pair) continue;
    const key = pair[1]!;
    const inline = pair[2]!.trim();
    if (
      key === 'description' &&
      (field.trimEnd().includes('\n') || /^[>|][\d+-]*(?:[ \t]+#.*)?$/.test(inline))
    ) {
      // 单独解析这个字段，避免其他元数据格式有误时丢失可用的描述。
      const doc = parseDocument(field, { schema: 'failsafe' });
      const description = doc.get('description');
      if (!doc.errors.length && typeof description === 'string' && description.trim())
        fields[key] = description;
    } else {
      fields[key] = inline.replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  return fields;
}
