import {
  AcpDriver,
  type AcpInitializeResponse,
  type AcpSessionInfo,
} from '@hi-harness/harness-adapter/driver-acp';
import type { DshOptions } from '@hi-harness/harness-driver-dsh/contract';
import { WorkspaceError, type HarnessInfo } from '@hi-harness/harness-adapter/driver';
import { readDshTranscript } from './history-transcript.js';
import { dshHome, dshHistorySummaries } from './history-summaries.js';

export type { DshOptions } from '@hi-harness/harness-driver-dsh/contract';

const maxSessionCacheEntries = 500;

interface CachedSessionMeta {
  title: string;
  cwd: string;
  updatedAt?: string;
}

function hasDisabledFlag(args: readonly string[] | undefined, tool: string): boolean {
  if (!args?.length) return false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--disallowedTools' || arg === '--disable-tools' || arg === '--disabled-tools') {
      const next = args[i + 1];
      if (
        next &&
        next
          .split(',')
          .map((s) => s.trim())
          .includes(tool)
      )
        return true;
    } else if (
      (arg.startsWith('--disallowedTools=') ||
        arg.startsWith('--disable-tools=') ||
        arg.startsWith('--disabled-tools=')) &&
      arg
        .slice(arg.indexOf('=') + 1)
        .split(',')
        .map((s) => s.trim())
        .includes(tool)
    ) {
      return true;
    }
  }
  return false;
}

export class DshDriver extends AcpDriver {
  private readonly sessionCache = new Map<string, CachedSessionMeta>();

  constructor(private readonly dshOptions: DshOptions) {
    super('dsh', dshOptions, 'deepseek-harness-acp', ['--profile', 'acp']);
  }

  private canReadImage(initialized: AcpInitializeResponse | undefined): boolean {
    if (this.dshOptions.readImage === false) return false;
    if (this.dshOptions.disabledTools?.includes('read_image')) return false;
    if (hasDisabledFlag(this.dshOptions.commandArgs, 'read_image')) return false;
    const meta = initialized?.agentCapabilities?._meta as Record<string, unknown> | undefined;
    if (meta) {
      if (meta.read_image === false) return false;
      if (Array.isArray(meta.disabledTools) && meta.disabledTools.includes('read_image'))
        return false;
      if (Array.isArray(meta.tools) && !meta.tools.includes('read_image')) return false;
    }
    return true;
  }

  protected override extendCapabilities(
    capabilities: HarnessInfo['capabilities'],
    initialized: AcpInitializeResponse | undefined,
    available: boolean,
  ): HarnessInfo['capabilities'] {
    return {
      ...capabilities,
      imageResourceLinks:
        available && Boolean(capabilities.resourceLinks) && this.canReadImage(initialized),
    };
  }

  private rememberSession(id: string, meta: CachedSessionMeta) {
    this.sessionCache.delete(id);
    this.sessionCache.set(id, meta);
    if (this.sessionCache.size > maxSessionCacheEntries) {
      const oldest = this.sessionCache.keys().next().value;
      if (oldest !== undefined) this.sessionCache.delete(oldest);
    }
  }

  private getCachedSession(id: string): CachedSessionMeta | undefined {
    const cached = this.sessionCache.get(id);
    if (!cached) return undefined;
    this.sessionCache.delete(id);
    this.sessionCache.set(id, cached);
    return cached;
  }

  async readHistoryReference(nativeId: string) {
    const cached = this.getCachedSession(nativeId);
    if (cached) {
      try {
        return {
          id: nativeId,
          title: cached.title,
          cwd: cached.cwd,
          ...(cached.updatedAt !== undefined ? { updatedAt: cached.updatedAt } : {}),
          messages: await readDshTranscript(dshHome(this.options), nativeId, cached.cwd),
        };
      } catch (error) {
        if (!(error instanceof WorkspaceError) || error.code !== 'unavailable') throw error;
        this.sessionCache.delete(nativeId);
      }
    }
    let cursor: string | undefined;
    const visited = new Set<string>();
    do {
      const page = await this.historyPage(
        { allProjects: true, ...(cursor ? { cursor } : {}) },
        nativeId,
      );
      const [session] = page.items;
      if (session?.cwd) {
        const updatedAt =
          session.updatedAt !== undefined ? new Date(session.updatedAt).toISOString() : undefined;
        this.rememberSession(nativeId, {
          title: session.title,
          cwd: session.cwd,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        });
        return {
          id: nativeId,
          title: session.title,
          cwd: session.cwd,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          messages: await readDshTranscript(dshHome(this.options), nativeId, session.cwd),
        };
      }
      cursor = page.nextCursor;
      if (cursor && visited.has(cursor)) throw new Error('ACP history cursor did not advance');
      if (cursor) visited.add(cursor);
    } while (cursor);
    throw new WorkspaceError('unavailable', 'DSH session is unavailable');
  }

  protected override async historySummaries(sessions: AcpSessionInfo[]) {
    const enriched = await dshHistorySummaries(sessions, this.options);
    for (const session of enriched) {
      if (!session.cwd) continue;
      this.rememberSession(session.sessionId, {
        title: session.title?.trim() || session.sessionId,
        cwd: session.cwd,
        ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
      });
    }
    return enriched;
  }

  override async dispose() {
    this.sessionCache.clear();
    await super.dispose();
  }
}
