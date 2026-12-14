import { createHash, randomUUID } from 'node:crypto';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { arch, platform, release } from 'node:os';
import { execFile } from 'node:child_process';
import { z } from 'zod';
import {
  listDirectories,
  readLocalConfigText,
  removeDirectory,
  writePrivateTextFile,
} from '@hi-harness/fs';
import type { DesktopDiagnosticSubmission } from '@hi-harness/contracts';
import { redactDiagnostics } from '@hi-harness/diagnostics';
import { createLogger } from '@hi-harness/observability';
import {
  diagnosticSession,
  reportOwnerSchema,
  sameReportOwner,
  serviceOrigin,
  type ReportOwner,
} from './diagnostic-handoff.js';
export interface DiagnosticBacklog {
  owner(id: string): ReportOwner | undefined;
  hasPending(unboundOnly?: boolean): boolean;
  bind(owner: ReportOwner): Promise<void>;
  expire(earliest: number): Promise<void>;
  next(
    owner: ReportOwner,
    queued: ReadonlyMap<string, unknown>,
    deviceId: string,
  ): DesktopDiagnosticSubmission | undefined;
  notificationAttempted(id: string, owner: ReportOwner): boolean;
  acknowledge(id: string, owner: ReportOwner): Promise<void>;
}
export type OpenDiagnosticBacklog = (root: string, earliest: number) => Promise<DiagnosticBacklog>;

const day = 86_400_000;
const maxReportBytes = 5 * 1024 * 1024;
const maxQueueBytes = 50 * 1024 * 1024;
const idSchema = z.string().regex(/^[a-f0-9-]{36,64}$/);
const kinds = new Set(['runtime_exit', 'native_crash', 'native_incident', 'performance_incident']);
const receipts = z.object({
  at: z.number(),
  context: reportOwnerSchema.optional(),
  createdAt: z.number(),
  detailed: z.boolean(),
  serviceUrl: z.string().optional(),
});
const stateSchema = z.object({
  deviceId: z.uuid(),
  identity: reportOwnerSchema.optional(),
  serviceUrl: z.string().optional(),
  localServiceUrl: z.string().optional(),
  budgetDay: z.number().int().nonnegative().optional(),
  bytes: z.number().int().nonnegative().optional(),
  sent: z.record(idSchema, receipts),
  dropped: z.number().nonnegative(),
});
const entrySchema = z.object({
  id: idSchema,
  kind: z.string(),
  createdAt: z.number(),
  context: reportOwnerSchema.optional(),
  serviceUrl: z.string().optional(),
  bytes: z
    .number()
    .int()
    .positive()
    .max(6 * 1024 * 1024),
  detailed: z.boolean(),
  encoding: z.enum(['json', 'gzip']).default('gzip'),
  payloadFile: z.enum(['payload.base64', 'payload-next.base64']).default('payload.base64'),
  nextAttempt: z.number(),
  attempts: z.number().int().nonnegative(),
});
type Entry = z.infer<typeof entrySchema> & { base64: string };
function validIncident(kind: string, payload: unknown) {
  return (
    kinds.has(kind) &&
    (kind !== 'native_incident' ||
      ['renderer_crash', 'web_content_process_terminated'].includes(
        String((payload as { code?: unknown })?.code),
      ))
  );
}

async function readDeviceOS() {
  const kernel = release();
  const system = platform();
  const names: Partial<Record<NodeJS.Platform, string>> = {
    darwin: 'macOS',
    win32: 'Windows',
    linux: 'Linux',
  };
  let version = kernel;
  if (system === 'darwin') {
    try {
      const result = await promisify(execFile)('/usr/bin/sw_vers', ['-productVersion'], {
        timeout: 1000,
      });
      version = result.stdout.trim();
    } catch {
      version = '';
    }
  }
  return { release: kernel, arch: arch(), name: names[system] ?? system, version };
}

/** 端侧只暂存脱敏材料，服务确保持久接管后才删除。 */
export async function createMonitoringOutbox(
  directory: string,
  options: {
    openBacklog?: OpenDiagnosticBacklog;
    clock?: () => number;
    onOwnerChange?: () => void;
  } = {},
) {
  const root = join(directory, 'monitoring');
  const clock = options.clock ?? Date.now;
  const stateFile = join(root, 'state.json');
  const file = await readLocalConfigText(stateFile, { optional: true });
  const state: z.infer<typeof stateSchema> = file
    ? stateSchema.parse(JSON.parse(file))
    : { deviceId: randomUUID(), sent: {}, dropped: 0 };
  const pending = new Map<string, Entry>();
  const backlog = await options.openBacklog?.(root, clock() - 7 * day);
  const os = await readDeviceOS();
  let session: ReturnType<typeof diagnosticSession> | undefined;
  let selectedByHost = false;
  let active = false;
  let writes = Promise.resolve();
  const log = createLogger('monitoring');
  const folder = (id: string) => join(root, 'queue', id);
  function persist<T>(operation: () => Promise<T>): Promise<T> {
    const task = writes.then(operation);
    writes = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  function remember() {
    return writePrivateTextFile(stateFile, JSON.stringify(state));
  }
  function save(entry: Entry) {
    const { base64: _body, ...meta } = entry;
    return writePrivateTextFile(join(folder(entry.id), 'entry.json'), JSON.stringify(meta));
  }
  async function replaceBody(entry: Entry, previous?: Entry) {
    if (previous)
      entry.payloadFile =
        previous.payloadFile === 'payload.base64' ? 'payload-next.base64' : 'payload.base64';
    await writePrivateTextFile(join(folder(entry.id), entry.payloadFile), entry.base64);
    await save(entry);
    pending.set(entry.id, entry);
    if (previous) await removeDirectory(join(folder(entry.id), previous.payloadFile));
  }
  function fits(entryBytes: number, previous?: Entry) {
    const total = [...pending.values()].reduce((sum, e) => sum + e.bytes, 0);
    return (
      (pending.size < 100 || !!previous) &&
      total + entryBytes - (previous?.bytes ?? 0) <= maxQueueBytes
    );
  }
  for (const id of (await listDirectories(join(root, 'queue'))).slice(0, 200)) {
    if (!idSchema.safeParse(id).success) continue;
    const meta = await readLocalConfigText(join(folder(id), 'entry.json'), {
      optional: true,
      maxBytes: 64 * 1024,
    });
    if (!meta) continue;
    const entry: Entry = { ...entrySchema.parse(JSON.parse(meta)), base64: '' };
    if (entry.id !== id) throw new Error('monitoring_queue_invalid');
    // 旧版先后写入的两条队列可能只有一条来得及绑定账号。
    entry.context ??= backlog?.owner(id);
    if (!kinds.has(entry.kind) || entry.createdAt < clock() - 7 * day) {
      await removeDirectory(folder(id));
      continue;
    }
    entry.base64 = (await readLocalConfigText(join(folder(id), entry.payloadFile), {
      maxBytes: 8 * 1024 * 1024,
    }))!;
    const previous = Buffer.from(entry.base64, 'base64');
    if (previous.length !== entry.bytes) throw new Error('monitoring_queue_invalid');
    const bytes =
      entry.encoding === 'gzip'
        ? await promisify(gunzip)(previous, { maxOutputLength: maxReportBytes })
        : previous;
    const report = JSON.parse(bytes.toString());
    if (report.id !== id || report.kind !== entry.kind) throw new Error('monitoring_queue_invalid');
    if (
      !validIncident(entry.kind, report.payload) ||
      bytes.length > maxReportBytes ||
      !fits(bytes.length)
    ) {
      await removeDirectory(folder(id));
      state.dropped++;
      continue;
    }
    if (entry.encoding === 'gzip') {
      await replaceBody(
        { ...entry, encoding: 'json', bytes: bytes.length, base64: bytes.toString('base64') },
        entry,
      );
    } else pending.set(id, entry);
  }
  await remember();

  async function setLocalService(value: string) {
    const url = serviceOrigin(value);
    if (!['127.0.0.1', '[::1]'].includes(new URL(url).hostname))
      throw new Error('monitoring_invalid_local_service');
    return persist(async () => {
      // 首次确认的本机地址用于绑定升级前及启动初期尚无目标的历史材料。
      state.localServiceUrl ??= url;
      if (
        !selectedByHost &&
        (!state.serviceUrl || state.serviceUrl === state.localServiceUrl) &&
        state.serviceUrl !== url
      ) {
        if (state.serviceUrl) {
          delete state.identity;
          options.onOwnerChange?.();
        }
        state.serviceUrl = url;
      }
      for (const entry of pending.values()) {
        if (!entry.serviceUrl) {
          entry.serviceUrl = state.localServiceUrl;
          await save(entry);
        }
      }
      await remember();
    });
  }

  async function setSession(value: string, agentId?: string, token?: string) {
    const url = serviceOrigin(value);
    selectedByHost = true;
    if (session?.matches(url, agentId, token)) return;
    session?.close();
    session = agentId && token ? diagnosticSession(url, agentId, token) : undefined;
    return persist(async () => {
      // 新凭据的账号在 GET 返回之前尚未确认，同一 Agent ID 也不能推断账号相同。
      if (state.identity || (state.serviceUrl && state.serviceUrl !== url))
        options.onOwnerChange?.();
      delete state.identity;
      state.serviceUrl = url;
      await remember();
    });
  }
  function bindOwner(owner: ReportOwner, url = state.serviceUrl) {
    return persist(async () => {
      if (url !== state.serviceUrl || (session?.owner && !sameReportOwner(owner, session.owner)))
        return;
      if (state.identity && !sameReportOwner(state.identity, owner)) options.onOwnerChange?.();
      state.identity = owner;
      for (const entry of pending.values()) {
        if (!entry.context && entry.serviceUrl === url) {
          entry.context = owner;
          await save(entry);
        }
      }
      if (url === state.localServiceUrl) await backlog?.bind(owner);
      await remember();
    });
  }
  function capture(
    kind: string,
    payload: unknown,
    context: ReportOwner | null | undefined = state.identity,
    stableId?: string,
    createdAt = clock(),
    capturedService: string | null | undefined = state.serviceUrl,
    sourceOS: {
      release: string;
      arch: string;
      name?: string | undefined;
      version?: string | undefined;
    } = os,
  ) {
    return persist(async () => {
      if (!validIncident(kind, payload)) return;
      if (
        !Number.isFinite(createdAt) ||
        createdAt < clock() - 7 * day ||
        createdAt > clock() + 60_000
      ) {
        state.dropped++;
        return;
      }
      const detailed = !!(
        payload &&
        typeof payload === 'object' &&
        ('nodeReport' in payload || 'crash' in payload)
      );
      const id = stableId
        ? createHash('sha256')
            .update(JSON.stringify([state.deviceId, context?.scope ?? null, stableId]))
            .digest('hex')
        : randomUUID();
      const sent = state.sent[id];
      const prior = pending.get(id);
      if ((sent && (sent.detailed || !detailed)) || (prior && (prior.detailed || !detailed)))
        return;
      const reportTime = prior?.createdAt ?? sent?.createdAt ?? createdAt;
      const envelope = {
        formatVersion: 1,
        id,
        encoding: 'json',
        kind,
        capturedAt: new Date(reportTime).toISOString(),
        deviceId: state.deviceId,
        os: sourceOS,
        payload,
      };
      if (Buffer.byteLength(JSON.stringify(envelope)) > maxReportBytes) {
        state.dropped++;
        return;
      }
      const body = Buffer.from(JSON.stringify(redactDiagnostics(envelope)));
      if (body.length > maxReportBytes || !fits(body.length, prior)) {
        state.dropped++;
        return;
      }
      await replaceBody(
        {
          id,
          kind,
          createdAt: reportTime,
          detailed,
          encoding: 'json',
          base64: body.toString('base64'),
          context: prior?.context ?? sent?.context ?? context ?? backlog?.owner(id),
          serviceUrl:
            prior?.serviceUrl ?? sent?.serviceUrl ?? capturedService ?? state.localServiceUrl,
          bytes: body.length,
          attempts: 0,
          nextAttempt: createdAt,
          payloadFile: 'payload.base64',
        },
        prior,
      );
      return id;
    });
  }

  async function expire() {
    const earliest = clock() - 7 * day;
    for (const [id, entry] of pending)
      if (entry.createdAt < earliest) {
        await removeDirectory(folder(id));
        pending.delete(id);
      }
    await backlog?.expire(earliest);
    for (const [id, receipt] of Object.entries(state.sent))
      if (receipt.at < earliest) delete state.sent[id];
  }
  async function pump() {
    if (active) return;
    active = true;
    const target = session;
    try {
      await persist(expire);
      if (
        !target ||
        target !== session ||
        (target.owner && !pending.size && !backlog?.hasPending())
      )
        return;
      const auth = await target.inspect();
      if (target !== session) return;
      const owner = { scope: auth.scope, principalId: auth.principalId };
      target.owner = owner;
      if (
        !state.identity ||
        !sameReportOwner(state.identity, owner) ||
        [...pending.values()].some((e) => !e.context && e.serviceUrl === target.origin) ||
        (state.localServiceUrl === target.origin && backlog?.hasPending(true))
      ) {
        await bindOwner(owner, target.origin);
      }
      if (target !== session || !auth.available) return;
      const now = clock();
      const entry = [...pending.values()].find(
        (e) =>
          e.serviceUrl === target.origin &&
          e.context &&
          sameReportOwner(e.context, owner) &&
          e.nextAttempt <= now,
      );
      const localBacklog = target.origin === state.localServiceUrl ? backlog : undefined;
      let report: DesktopDiagnosticSubmission;
      if (entry) {
        report = JSON.parse(Buffer.from(entry.base64, 'base64').toString());
        report.encoding = 'json';
      } else {
        const next = localBacklog?.next(owner, pending, state.deviceId);
        if (!next) return;
        report = next;
      }
      const id = report.id;
      const sent = state.sent[id];
      // 旧回执证明目的地已收文件；新回执只证明 Runtime 接管了报告。
      if (entry && sent && !sent.serviceUrl && (sent.detailed || !entry.detailed))
        (report.delivery ??= {}).file = 'delivered';
      if (localBacklog?.notificationAttempted(id, owner))
        (report.delivery ??= {}).notification = 'attempted';
      if (
        state.bytes &&
        state.budgetDay === Math.floor(now / day) &&
        target.origin === state.localServiceUrl
      )
        (report.delivery ??= {}).previousUploadBudget = {
          day: state.budgetDay,
          bytes: state.bytes,
        };
      try {
        await target.submit(id, JSON.stringify(report));
      } catch (error) {
        if (target === session && entry)
          await persist(async () => {
            if (pending.get(id) !== entry) return;
            entry.attempts++;
            entry.nextAttempt =
              now +
              Math.min(1800_000, 30_000 * 2 ** Math.min(entry.attempts, 6)) +
              Math.floor(Math.random() * 5000);
            await save(entry);
          });
        throw error;
      }
      await persist(async () => {
        if (entry) {
          state.sent[id] = {
            at: now,
            createdAt: entry.createdAt,
            detailed: entry.detailed,
            context: entry.context,
            serviceUrl: target.origin,
          };
          const oldest = Object.entries(state.sent).sort((a, b) => a[1].at - b[1].at);
          for (const [key] of oldest.slice(0, Math.max(0, oldest.length - 4000)))
            delete state.sent[key];
          await remember();
        }
        await localBacklog?.acknowledge(id, owner);
        if (entry && pending.get(id) === entry) {
          await removeDirectory(folder(id));
          pending.delete(id);
        }
      });
    } catch {
      if (target === session) log.warn('monitoring.handoff_unconfirmed');
    } finally {
      active = false;
    }
  }
  async function identify(owner: ReportOwner) {
    // 服务业务可能仍在为另一个账号执行。原生会话生效后，由它的认证结果决定当前报告归属。
    if (session && (!session.owner || !sameReportOwner(owner, session.owner))) return;
    await bindOwner(owner);
  }
  return { state, pending, capture, identify, setLocalService, setSession, pump, os };
}
