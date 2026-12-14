import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { join } from 'node:path';
import {
  ApplicationError,
  type DiagnosticArchive,
  type DiagnosticRange,
  type DiagnosticUpload,
  type DiagnosticWarningCode,
  type RequestContext,
} from '@hi-harness/contracts';
import { createPrivateFile, readLocalFileChunks, withPrivateTempDirectory } from '@hi-harness/fs';
import { collectRecords } from './records.js';
import { createArchive, runtimeLog } from './archive.js';
import type { DiagnosticOptions, DiagnosticService, DiagnosticUploadFile } from './api.js';

const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
function range(input: unknown): DiagnosticRange {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ApplicationError('invalid_request', 'A time range is required');
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).length !== 2 ||
    !['from', 'to'].every((key) => typeof value[key] === 'string' && iso.test(value[key] as string))
  )
    throw new ApplicationError('invalid_request', 'Invalid diagnostic time range');
  const from = Date.parse(value['from'] as string),
    to = Date.parse(value['to'] as string);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to)
    throw new ApplicationError('invalid_request', 'Select a valid time range');
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

export function createDiagnosticService(options: DiagnosticOptions): DiagnosticService {
  let active = false;
  const uploads = new Map<string, DiagnosticUpload>();
  const owner = (context: RequestContext) =>
    JSON.stringify([
      context.scope.tenantId,
      context.scope.accountId,
      context.scope.agentId,
      context.principalId,
    ]);
  const claim = () => {
    if (active) throw new ApplicationError('conflict', 'A diagnostic task is already running');
    active = true;
  };
  async function prepare<T>(
    context: RequestContext,
    input: DiagnosticRange,
    selected: DiagnosticRange,
    use: (file: DiagnosticUploadFile) => Promise<T>,
  ): Promise<T> {
    const username = (await options.accountUsername?.(context)) ?? context.scope.accountId;
    const userId = username
      .split('@')[0]!
      .replace(/[^\p{L}\p{N}_.-]/gu, '-')
      .slice(0, 64);
    const stamp = (value: string) => value.slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    const filename = `HH-diagnostics-${userId}-${stamp(input.from)}_${stamp(input.to)}.zip`;
    return withPrivateTempDirectory(async (directory) => {
      const decisions = await createPrivateFile(join(directory, 'decisions.jsonl'));
      let counts;
      try {
        const executions = await createPrivateFile(join(directory, 'executions.jsonl'));
        try {
          counts = await options.storage.transaction(context, (tx) =>
            collectRecords(tx, selected, (chunk, kind) =>
              (kind === 'decisions' ? decisions : executions).writeFile(chunk),
            ),
          );
        } finally {
          await executions.close();
        }
      } finally {
        await decisions.close();
      }
      const warningCodes: DiagnosticWarningCode[] = [];
      const legacyWarnings: Record<DiagnosticWarningCode, string> = {
        runtime_logs_unavailable: '运行日志不可用，已导出判断和执行记录。',
        runtime_logs_missing_timestamps: '部分日志缺少可定位的时间戳，未包含在所选时段内。',
      };
      const channels = await options.channels?.(context);
      const path = join(directory, 'diagnostics.zip');
      const archive = await createArchive(path);
      let result;
      async function* json(value: () => unknown) {
        yield Buffer.from(JSON.stringify(value(), null, 2) + '\n');
      }
      try {
        archive.add('runtime.log', runtimeLog(options.logPath, selected, warningCodes));
        for (const name of ['decisions.jsonl', 'executions.jsonl'])
          await archive.add(name, readLocalFileChunks(join(directory, name)));
        if (channels)
          await archive.add(
            'channels.json',
            json(() => channels),
          );
        await archive.add(
          'manifest.json',
          json(() => ({
            formatVersion: 1,
            exportedAt: new Date().toISOString(),
            range: selected,
            scope: context.scope,
            currentBuild: options.build ?? null,
            currentDecisionProvider: options.decisionProvider ?? null,
            counts: { decisionRecords: counts.decisions, executionRecords: counts.executions },
            warnings: warningCodes.map((code) => legacyWarnings[code]),
            notes: [
              '判断与执行记录限定为当前账号和 Agent；运行日志来自本应用进程。',
              '按事件发生时间、判断和交付时间、执行与所选时段的重叠范围导出。',
              '当前版本与判断服务为导出时的配置。',
              '运行日志按时间戳近似定位，无时间戳的续行随前一条日志导出。',
              '包内包含所选记录中的消息、判断上下文和工具执行内容。',
            ],
          })),
        );
        result = await archive.finish();
      } finally {
        await archive.close();
      }
      return use({
        path,
        filename,
        ...result,
        warnings: warningCodes.map((code) => legacyWarnings[code]),
        warningCodes,
      });
    });
  }
  return {
    status(context) {
      return { available: !!options.upload, upload: uploads.get(owner(context)) ?? null };
    },
    startUpload(context, input) {
      const selected = range(input);
      const upload = options.upload;
      if (!upload) throw new ApplicationError('unavailable', 'Diagnostic upload is not configured');
      claim();
      const job: DiagnosticUpload = {
        id: randomUUID(),
        range: selected,
        state: 'preparing',
        uploadedBytes: 0,
        bytes: 0,
        warnings: [],
      };
      uploads.set(owner(context), job);
      // Respond immediately; the Runtime owns this operation independently of the drawer/request.
      void (async () => {
        try {
          await setImmediate();
          const receipt = await prepare(
            context,
            input as DiagnosticRange,
            selected,
            async (file) => {
              Object.assign(job, {
                filename: file.filename,
                bytes: file.bytes,
                warnings: file.warnings,
                warningCodes: file.warningCodes,
                state: 'uploading',
              });
              return upload(context, job.id, file, (bytes) => {
                job.uploadedBytes = bytes;
              });
            },
          );
          Object.assign(job, {
            state: 'succeeded',
            uploadedBytes: job.bytes,
            objectKey: receipt.objectKey,
          });
        } catch (error) {
          job.state = 'failed';
          job.error = error instanceof ApplicationError ? error.code : 'upload_failed';
        } finally {
          active = false;
        }
      })();
      return structuredClone(job);
    },
    async export(context, input): Promise<DiagnosticArchive> {
      const selected = range(input);
      claim();
      try {
        return await prepare(context, input as DiagnosticRange, selected, async (file) => {
          const chunks: Uint8Array[] = [];
          for await (const chunk of readLocalFileChunks(file.path)) chunks.push(chunk);
          return {
            filename: file.filename,
            bytes: file.bytes,
            warnings: file.warnings,
            warningCodes: file.warningCodes,
            archiveBase64: Buffer.concat(chunks).toString('base64'),
          };
        });
      } finally {
        active = false;
      }
    },
  };
}
