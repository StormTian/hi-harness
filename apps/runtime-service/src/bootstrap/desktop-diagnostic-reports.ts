import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  ApplicationError,
  type DesktopDiagnosticReport,
  type RequestContext,
} from '@hi-harness/contracts';
import { type DesktopDiagnosticReporter, redactDiagnostics } from '@hi-harness/diagnostics';
import {
  listRegularFiles,
  readLocalConfigText,
  removePrivateFile,
  writePrivateTextFile,
} from '@hi-harness/fs';
import { createLogger } from '@hi-harness/observability';

const day = 86_400_000;
const maxBytes = 5 * 1024 ** 2;
const budgetBytes = 50 * 1024 ** 2;
const reportId = z.string().regex(/^(?:[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/);
const kind = z.enum(['runtime_exit', 'native_crash', 'native_incident', 'performance_incident']);
const capturedAt = z.iso.datetime();
const reportSchema = z.strictObject({
  id: reportId,
  kind,
  capturedAt,
  deviceId: z.uuid(),
  formatVersion: z.literal(1),
  encoding: z.literal('json'),
  os: z.strictObject({
    release: z.string().max(200),
    arch: z.string().max(64),
    name: z.string().max(100).optional(),
    version: z.string().max(200).optional(),
  }),
  payload: z.record(z.string(), z.json()),
});
const previousUploadBudget = z.strictObject({
  day: z.number().int().nonnegative(),
  bytes: z.number().int().min(0).max(budgetBytes),
});
const submission = reportSchema.extend({
  delivery: z
    .strictObject({
      file: z.literal('delivered').optional(),
      notification: z.literal('attempted').optional(),
      previousUploadBudget: previousUploadBudget.optional(),
    })
    .optional(),
});
const contextSchema = z.object({
  scope: z.object({ tenantId: z.string(), accountId: z.string(), agentId: z.string() }),
  principalId: z.string(),
  requestId: z.string(),
  traceId: z.string(),
});
const receiptSchema = z.object({
  id: reportId,
  kind,
  capturedAt,
  deviceId: z.uuid(),
  context: contextSchema,
  detailed: z.boolean(),
  pendingBytes: z.number().int().nonnegative(),
  report: reportSchema.optional(),
  file: z.enum(['pending', 'delivered']),
  notification: z.enum(['pending', 'attempted', 'sent', 'failed', 'skipped']),
  attempts: z.number().int().nonnegative(),
  nextAttempt: z.number().nonnegative(),
  previousUploadBudget: previousUploadBudget.optional(),
  uploadDay: z.number().int(),
  uploadedBytes: z.number().int().nonnegative(),
});
type Receipt = z.infer<typeof receiptSchema>;

function keyOf({ context, deviceId, id }: Pick<Receipt, 'context' | 'deviceId' | 'id'>) {
  const { tenantId, accountId, agentId } = context.scope;
  return createHash('sha256')
    .update(JSON.stringify([tenantId, accountId, agentId, context.principalId, deviceId, id]))
    .digest('hex');
}

export async function createDesktopDiagnosticReports(
  directory: string,
  reporter: DesktopDiagnosticReporter,
) {
  const entries = new Map<string, Receipt>();
  const damaged = new Set<string>();
  const log = createLogger('desktop-diagnostic-reports');
  const path = (key: string) => join(directory, key + '.json');
  const today = () => Math.floor(Date.now() / day);
  const expired = (entry: Receipt) =>
    Date.parse(entry.capturedAt) < Date.now() - 7 * day &&
    entry.uploadDay !== today() &&
    entry.previousUploadBudget?.day !== today();
  let stopped = false;
  let loadState: 'loading' | 'ready' | 'failed' = 'loading';
  let loadingPromise: Promise<void>;
  let timer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let loadRetryAttempts = 0;
  const activeAccepts = new Set<Promise<unknown>>();

  let writing = Promise.resolve();
  function serialized<T>(operation: () => Promise<T>) {
    const next = writing.then(operation);
    writing = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  async function save(key: string, entry: Receipt) {
    if (entry.file === 'delivered' && entry.notification !== 'pending') {
      delete entry.report;
      entry.pendingBytes = 0;
    }
    await writePrivateTextFile(path(key), JSON.stringify(entry));
    entries.set(key, entry);
  }
  function update(key: string, change: (entry: Receipt) => void) {
    return serialized(async () => {
      const previous = entries.get(key);
      if (!previous) return;
      const entry = { ...previous };
      change(entry);
      await save(key, entry);
    });
  }

  async function deliverFile(key: string, entry: Receipt, report: DesktopDiagnosticReport) {
    if (entry.file !== 'pending' || entry.nextAttempt > Date.now()) return;
    const bytes = entry.pendingBytes;
    const uploadDay = today();
    let used = 0;
    let previousBytes = 0;
    for (const receipt of entries.values()) {
      if (receipt.deviceId !== entry.deviceId) continue;
      if (receipt.uploadDay === uploadDay) used += receipt.uploadedBytes;
      // 同一个旧日预算可能随多个报告或重交到达，每台设备只取一次最大值。
      if (receipt.previousUploadBudget?.day === uploadDay)
        previousBytes = Math.max(previousBytes, receipt.previousUploadBudget.bytes);
    }
    if (previousBytes + used + bytes > budgetBytes) return;
    try {
      await reporter.upload(entry.context, report);
    } catch {
      // 文件 hook 采用固定的幂等对象键，退避后可以重复写入同一版本。
      log.warn('diagnostics.file_delivery_deferred');
      await update(key, (current) => {
        if (current.detailed !== entry.detailed) return;
        current.attempts++;
        current.nextAttempt =
          Date.now() +
          Math.min(1_800_000, 30_000 * 2 ** Math.min(current.attempts, 6)) +
          Math.floor(Math.random() * 5000);
      });
      return;
    }
    await update(key, (current) => {
      current.uploadedBytes = (current.uploadDay === today() ? current.uploadedBytes : 0) + bytes;
      current.uploadDay = today();
      if (current.detailed === entry.detailed) current.file = 'delivered';
    });
  }
  async function deliverNotification(key: string, entry: Receipt, report: DesktopDiagnosticReport) {
    if (entry.notification !== 'pending' || !reporter.prepareNotification) return;
    let send: (() => Promise<boolean>) | null | undefined;
    try {
      send = await reporter.prepareNotification(entry.context, report);
    } catch {
      log.warn('diagnostics.notification_identity_unavailable');
    }
    if (send === null) {
      await update(key, (current) => {
        if (current.notification === 'pending') current.notification = 'skipped';
      });
      return;
    }
    if (!send) return;
    const claimed = await serialized(async () => {
      const current = entries.get(key);
      if (!current || current.notification !== 'pending') return false;
      await save(key, { ...current, notification: 'attempted' });
      return true;
    });
    if (!claimed) return;
    let sent = false;
    try {
      sent = await send();
    } catch {
      log.warn('diagnostics.notification_delivery_failed');
    }
    await update(key, (current) => {
      current.notification = sent ? 'sent' : 'failed';
    });
  }
  async function deliver(send: typeof deliverFile) {
    for (const [key] of entries) {
      if (stopped || loadState !== 'ready') return;
      const entry = entries.get(key)!;
      if (entry.report && Date.parse(entry.capturedAt) >= Date.now() - 7 * day)
        await send(key, entry, entry.report);
    }
  }

  // 文件写入与通知各自串行；上传阻塞、退避和当日配额不阻塞其他报告的通知。
  const lanes = [deliverFile, deliverNotification].map((send) => {
    let running: Promise<void> | undefined;
    return {
      pump() {
        if (stopped || loadState !== 'ready' || running) return;
        running = deliver(send)
          .catch(() => log.warn('diagnostics.delivery_deferred'))
          .finally(() => {
            running = undefined;
          });
      },
      drain: () => running,
    };
  });
  const pump = () => {
    for (const lane of lanes) lane.pump();
  };

  function clearRetryTimer() {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }
  function scheduleLoadRetry() {
    if (stopped || loadState !== 'failed' || retryTimer !== undefined) return;
    const delay = Math.min(300_000, 30_000 * 2 ** Math.min(loadRetryAttempts, 4));
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (stopped || loadState !== 'failed') return;
      loadRetryAttempts = Math.min(loadRetryAttempts + 1, 4);
      void startLoad();
    }, delay);
    retryTimer.unref();
  }
  // Scope trade-off: move receipt scanning off the synchronous startup critical path while keeping
  // unreadable-receipt tracking in memory (`damaged` Set) with backoff retry. Durable fail-closed
  // damaged-receipt persistence and O_NOFOLLOW regular-file helpers are deferred to a follow-up.
  async function loadExisting(): Promise<void> {
    clearRetryTimer();
    loadState = 'loading';
    if (stopped) {
      loadState = 'failed';
      return;
    }
    try {
      const nextEntries = new Map<string, Receipt>();
      const nextDamaged = new Set<string>();
      const names = await listRegularFiles(directory);
      for (const name of names) {
        if (stopped) {
          loadState = 'failed';
          return;
        }
        if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
        const key = name.slice(0, -5);
        try {
          const data = await readLocalConfigText(path(key), { maxBytes: maxBytes + 16_384 });
          const entry = receiptSchema.parse(JSON.parse(data!));
          if (
            keyOf(entry) !== key ||
            (entry.report &&
              (entry.report.id !== entry.id ||
                entry.report.deviceId !== entry.deviceId ||
                entry.report.kind !== entry.kind ||
                entry.report.capturedAt !== entry.capturedAt))
          )
            throw new Error('invalid_diagnostic_receipt');
          if (expired(entry)) await removePrivateFile(path(key));
          else nextEntries.set(key, entry);
        } catch {
          // 保留受损回执以便处理，避免因无法判断已发送状态而重复交付。
          nextDamaged.add(key);
          log.warn('diagnostics.receipt_unreadable');
        }
      }
      if (stopped) {
        loadState = 'failed';
        return;
      }
      entries.clear();
      for (const [key, entry] of nextEntries) entries.set(key, entry);
      damaged.clear();
      for (const key of nextDamaged) damaged.add(key);
      loadState = 'ready';
      loadRetryAttempts = 0;
      timer = setInterval(() => {
        void serialized(async () => {
          if (stopped) return;
          for (const [key, entry] of entries)
            if (expired(entry)) {
              await removePrivateFile(path(key));
              entries.delete(key);
            }
        }).catch(() => log.warn('diagnostics.cleanup_deferred'));
        pump();
      }, 30_000);
      timer.unref();
      pump();
    } catch {
      loadState = 'failed';
      log.warn('diagnostics.receipt_load_failed');
    } finally {
      if (loadState === 'failed' && !stopped) scheduleLoadRetry();
    }
  }
  function startLoad(): Promise<void> {
    clearRetryTimer();
    loadState = 'loading';
    const promise = loadExisting();
    loadingPromise = promise;
    return promise;
  }
  const currentLoadState = () => loadState;
  async function ensureLoaded() {
    if (stopped) throw new ApplicationError('unavailable', 'Diagnostic reports service closed');
    if (currentLoadState() === 'ready') return;
    if (currentLoadState() === 'failed') void startLoad();
    await loadingPromise;
    if (stopped) throw new ApplicationError('unavailable', 'Diagnostic reports service closed');
    if (currentLoadState() !== 'ready')
      throw new ApplicationError('unavailable', 'Diagnostic receipts unavailable');
  }
  loadingPromise = startLoad();

  return {
    async accept(context: RequestContext, input: unknown) {
      const task = (async () => {
        const parsed = submission.safeParse(input);
        if (!parsed.success)
          throw new ApplicationError('invalid_request', 'Invalid desktop diagnostic report');
        const { delivery, ...report } = parsed.data;
        const at = Date.parse(report.capturedAt);
        if (at < Date.now() - 7 * day || at > Date.now() + 60_000)
          throw new ApplicationError('invalid_request', 'Diagnostic date outside retention period');
        if (
          report.kind === 'native_incident' &&
          delivery?.file !== 'delivered' &&
          !['renderer_crash', 'web_content_process_terminated'].includes(
            String(report.payload.code),
          )
        )
          throw new ApplicationError('invalid_request', 'Invalid native incident');
        report.payload = redactDiagnostics(report.payload) as typeof report.payload;
        const bytes = Buffer.byteLength(JSON.stringify(report));
        if (bytes > maxBytes)
          throw new ApplicationError('too_large', 'Diagnostic report too large');
        const key = keyOf({ ...report, context });
        const detailed = Boolean(report.payload.nodeReport || report.payload.crash);
        await ensureLoaded();
        await serialized(async () => {
          if (stopped)
            throw new ApplicationError('unavailable', 'Diagnostic reports service closed');
          if (damaged.has(key))
            throw new ApplicationError('unavailable', 'Diagnostic receipt unavailable');
          const old = entries.get(key);
          if (old && (old.kind !== report.kind || old.capturedAt !== report.capturedAt))
            throw new ApplicationError('conflict', 'Diagnostic identity changed');
          const upgrade = Boolean(old && !old.detailed && detailed);
          const notification =
            delivery?.notification === 'attempted' && old?.notification === 'pending'
              ? 'attempted'
              : (old?.notification ??
                delivery?.notification ??
                (reporter.prepareNotification ? 'pending' : 'skipped'));
          const budget = delivery?.previousUploadBudget;
          const oldBudget = old?.previousUploadBudget;
          const baseline =
            budget?.day === today() &&
            (!oldBudget || oldBudget.day !== budget.day || oldBudget.bytes < budget.bytes)
              ? budget
              : oldBudget;
          if (old && !upgrade) {
            const file =
              delivery?.file === 'delivered' && detailed === old.detailed ? 'delivered' : old.file;
            if (file !== old.file || notification !== old.notification || baseline !== oldBudget)
              await save(key, { ...old, file, notification, previousUploadBudget: baseline });
            return;
          }
          if (!old && entries.size >= 1000)
            throw new ApplicationError('rate_limited', 'Diagnostic receipt capacity reached');
          const file = delivery?.file ?? 'pending';
          let pendingBytes = bytes;
          for (const [id, item] of entries) if (id !== key) pendingBytes += item.pendingBytes;
          if (pendingBytes > budgetBytes)
            throw new ApplicationError('rate_limited', 'Diagnostic queue capacity reached');
          await save(key, {
            id: report.id,
            deviceId: report.deviceId,
            kind: report.kind,
            capturedAt: report.capturedAt,
            context,
            detailed,
            file,
            notification,
            report,
            pendingBytes: bytes,
            attempts: 0,
            nextAttempt: 0,
            uploadedBytes: old?.uploadedBytes ?? 0,
            previousUploadBudget: baseline,
            uploadDay: old?.uploadDay ?? -1,
          });
        });
        if (!stopped) setImmediate(pump);
        return { reportId: report.id };
      })();
      activeAccepts.add(task);
      try {
        return await task;
      } finally {
        activeAccepts.delete(task);
      }
    },
    async close() {
      stopped = true;
      clearRetryTimer();
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      await loadingPromise.catch(() => {});
      await Promise.allSettled([...activeAccepts]);
      await Promise.all(lanes.map((lane) => lane.drain()));
      await writing;
    },
  };
}
