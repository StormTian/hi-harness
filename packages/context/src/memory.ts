import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  fileModifiedAt,
  prepareAgentWorkspace,
  readOptionalTextFile,
  updatePrivateTextFile,
} from '@hi-harness/fs';
import { createPromptService } from '@hi-harness/prompts';
import { ApplicationError, type AgentDefinition } from '@hi-harness/contracts';

/** Main-chat memory files in the PA workspace: hi bot's persona and what hi bot knows about the user. */
export const memoryFiles = { agent: 'AGENT.md', user: 'USER.md' } as const;
export type MemoryFile = keyof typeof memoryFiles;
/** Injected into every main-chat Run; keep them short. */
export const memoryMaxChars = 8_000;

// Lengths and SHA-256 of previously shipped default persona files.
const legacyAgentDefaults = new Map([
  [595, 'd3a454babf1a1c0345663256bac2a8b79b23c8fc9041e9bd95f6b1713414faef'],
  [181, '4c2862cab9d23d13bab67df31e1d47aa3535a7ca2118bd531f57f7923f5d6417'],
  [190, '5c1a5ada2832dd63bebfb3f93e126473cae46d0b37d5d281f14d882c70ab6c2a'],
  [385, '02f066e12858ecdd4ed0fe2cf159ceef69fb31f5baad4c1cdc1252e18e563306'],
]);

function isLegacyAgentDefault(text: string): boolean {
  const digest = legacyAgentDefaults.get(text.length);
  return digest !== undefined && createHash('sha256').update(text).digest('hex') === digest;
}

type MemoryWorkspace = Pick<AgentDefinition, 'workspace' | 'initialDisplayLanguage'>;
type PersonaLanguage = NonNullable<AgentDefinition['initialDisplayLanguage']>;
const defaultAgentText: Partial<Record<PersonaLanguage, string>> = {};
let legacyAgentUpgrade: Promise<string | undefined> | undefined;

// Compiled context trims memory text before comparing snapshots.
export function isCurrentAgentDefault(text: string): boolean {
  return Object.values(defaultAgentText).some((value) => text === value.trim());
}

async function renderMemoryTemplate(
  file: MemoryFile,
  language: PersonaLanguage = 'en',
): Promise<string> {
  if (file === 'agent' && defaultAgentText[language] !== undefined)
    return defaultAgentText[language];
  const text = await loadMemoryTemplate(file, language);
  if (file === 'agent') defaultAgentText[language] = text;
  return text;
}

async function loadMemoryTemplate(file: MemoryFile, language: PersonaLanguage): Promise<string> {
  return (
    await createPromptService().render({
      id: file === 'agent' && language === 'en' ? 'memory.agent.en' : `memory.${file}`,
      version: file === 'agent' ? '1.4.0' : '1.0.0',
      variables: {},
    })
  ).text;
}

// A failed attempt stays disabled for this process so later turns do not wait again.
async function loadLegacyAgentUpgrade(): Promise<string | undefined> {
  if (defaultAgentText['zh-CN'] !== undefined) return defaultAgentText['zh-CN'];
  const timer = new AbortController();
  try {
    const text = await Promise.race([
      loadMemoryTemplate('agent', 'zh-CN').catch(() => undefined),
      delay(3_000, undefined, { signal: timer.signal }),
    ]);
    if (text !== undefined) defaultAgentText['zh-CN'] = text;
    return text;
  } finally {
    timer.abort();
  }
}

export interface MemoryDocument {
  text: string;
  /** Absent while the file has not been written; text is then the product template. */
  updatedAt?: string;
}

const location = (agent: Pick<AgentDefinition, 'workspace'>, file: MemoryFile) =>
  path.join(agent.workspace, memoryFiles[file]);

/** Read a memory file. A missing file shows the product template without creating the file. */
export async function readMemory(
  agent: MemoryWorkspace,
  file: MemoryFile,
): Promise<MemoryDocument> {
  const target = location(agent, file);
  const text = await readOptionalTextFile(target);
  if (text !== null) {
    const modified = await fileModifiedAt(target);
    return {
      text:
        file === 'agent' && isLegacyAgentDefault(text)
          ? ((await (legacyAgentUpgrade ??= loadLegacyAgentUpgrade())) ?? text)
          : text,
      ...(modified ? { updatedAt: modified.toISOString() } : {}),
    };
  }
  return { text: await renderMemoryTemplate(file, agent.initialDisplayLanguage) };
}

/** Create a missing memory file from the product template so the Agent can edit it in place. */
export async function ensureMemory(agent: MemoryWorkspace, file: MemoryFile): Promise<string> {
  const doc = await readMemory(agent, file);
  if (doc.updatedAt) return doc.text;
  const target = location(agent, file);
  await prepareAgentWorkspace(agent.workspace);
  let text = doc.text;
  await updatePrivateTextFile(target, (current) => (text = current ?? doc.text));
  return text;
}

export async function writeMemory(
  agent: MemoryWorkspace,
  file: MemoryFile,
  text: string,
  expectedText?: string,
): Promise<void> {
  if (text.length > memoryMaxChars) throw new Error('memory_too_large');
  await prepareAgentWorkspace(agent.workspace);
  const defaults =
    expectedText === undefined
      ? undefined
      : await renderMemoryTemplate(file, agent.initialDisplayLanguage);
  await updatePrivateTextFile(location(agent, file), async (current) => {
    const visible =
      file === 'agent' && current !== undefined && isLegacyAgentDefault(current)
        ? ((await (legacyAgentUpgrade ??= loadLegacyAgentUpgrade())) ?? current)
        : (current ?? defaults);
    if (expectedText !== undefined && visible !== expectedText)
      throw new ApplicationError('conflict', 'The profile changed. Reload it before saving.');
    const managed = /<!-- hh-memory:start -->[\s\S]*?<!-- hh-memory:end -->/;
    if (file === 'user' && current?.match(managed)?.[0] !== text.match(managed)?.[0])
      throw new ApplicationError('conflict', 'Correct a managed preference in the memory list.');
    return text;
  });
}

// Language values have one owner. The companion file points to the profile instead
// of duplicating a value that could get out of sync if the process stops mid-write.
const languageMarker = '<!-- hh:communication-language --> ';
const languageLabel = 'Preferred communication language: ';
const profileLines =
  /<!-- hh-memory:start -->[\s\S]*?(?:<!-- hh-memory:end -->|(?![\s\S]))|^<!-- hh:communication-language --> [^\r\n]*(?:\r?\n|$)/gm;

export function readCommunicationLanguage(profileText: string): string | undefined {
  const line = profileText
    .match(profileLines)
    ?.find((part) => part.startsWith(languageMarker + languageLabel));
  return line?.slice((languageMarker + languageLabel).length).trim() || undefined;
}

function updateLanguageLine(text: string, entry: string | null) {
  // Settings edits can move a manual line. Leave the generated memory block
  // intact, even if a quoted memory inside it contains the same marker.
  const rest = text.replace(profileLines, (part) => (part.startsWith(languageMarker) ? '' : part));
  const next = entry === null ? rest : languageMarker + entry + '\n' + rest;
  if (next !== text && next.length > memoryMaxChars)
    throw new ApplicationError('invalid_request', 'The profile would exceed its size limit.');
  return next;
}

/** Apply an explicit language choice to the PA files independently of the native sandbox. */
export async function setCommunicationLanguage(
  agent: MemoryWorkspace,
  language: string | null,
): Promise<void> {
  const userPath = location(agent, 'user');
  const agentPath = location(agent, 'agent');
  // Use the same locks as settings and memory projection. Every language change
  // takes the user lock first; both transformations are idempotent.
  await updatePrivateTextFile(userPath, async (current) => {
    const text = current ?? (await renderMemoryTemplate('user'));
    const user = updateLanguageLine(text, language === null ? null : languageLabel + language);
    await updatePrivateTextFile(agentPath, async (persona) =>
      updateLanguageLine(
        persona ?? (await renderMemoryTemplate('agent', agent.initialDisplayLanguage)),
        language === null
          ? null
          : 'Follow the explicit communication language in USER.md unless the user asks otherwise.',
      ),
    );
    return user;
  });
}
