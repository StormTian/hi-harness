import { redactDiagnostics } from '@hi-harness/diagnostics';

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const pick = (value: unknown, keys: readonly string[]) =>
  Object.fromEntries(
    keys.filter((key) => key in record(value)).map((key) => [key, record(value)[key]]),
  );

// Diagnostic files can be large. Preserve their structure within a one MiB evidence budget.
function bounded(value: unknown) {
  let remaining = 1024 * 1024;
  let truncated = false;
  const visit = (item: unknown, depth = 0): unknown => {
    if (remaining <= 0 || depth > 12) {
      truncated = true;
      return '[Truncated]';
    }
    if (typeof item === 'string') {
      const size = Math.min(remaining, 16_000);
      const bytes = Buffer.from(item);
      const text = bytes.subarray(0, size).toString('utf8');
      remaining -= Buffer.byteLength(JSON.stringify(text));
      if (bytes.length > size) truncated = true;
      return text;
    }
    remaining -= 16;
    if (Array.isArray(item)) {
      if (item.length > 256) truncated = true;
      const values = [];
      for (const entry of item.slice(0, 256)) {
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        values.push(visit(entry, depth + 1));
      }
      return values;
    }
    if (item && typeof item === 'object') {
      const entries = Object.entries(item);
      if (entries.length > 128) truncated = true;
      const values = [];
      for (const [key, entry] of entries.slice(0, 128)) {
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        remaining -= Buffer.byteLength(key) + 4;
        values.push([key, visit(entry, depth + 1)]);
      }
      return Object.fromEntries(values);
    }
    return item;
  };
  return { details: redactDiagnostics(visit(value)), truncated };
}

/** Runtime stderr only; omit request traffic and arbitrary structured business fields. */
export function crashLogTail(text: string) {
  return redactDiagnostics(
    text
      .slice(-128 * 1024)
      .split('\n')
      .filter(Boolean)
      .slice(-200)
      .flatMap<Record<string, unknown>>((line) => {
        const match = /^\[([^\]]+)\]\[([A-Z]+)\]\[([^\]]+)\]\[(.*)\]$/.exec(line);
        if (!match) return [{ text: line.slice(0, 2000) }];
        let fields: Record<string, unknown>;
        try {
          fields = JSON.parse(match[4]!);
        } catch {
          return [];
        }
        if (fields.event === 'http.request') return [];
        return [
          {
            at: match[1],
            level: match[2],
            component: match[3],
            fields: pick(fields, [
              'event',
              'error',
              'reason',
              'stage',
              'mode',
              'code',
              'signal',
              'errorType',
              'phase',
              'timeoutMs',
              'durationMs',
            ]),
          },
        ];
      }),
  );
}

/** Never select environment variables, CLI arguments, network interfaces or heap contents. */
export function nodeCrashDetails(value: unknown) {
  const report = record(value);
  return bounded({
    header: pick(report.header, [
      'reportVersion',
      'event',
      'trigger',
      'dumpEventTime',
      'dumpEventTimeStamp',
      'processId',
      'nodejsVersion',
      'arch',
      'platform',
      'osName',
      'osRelease',
      'osVersion',
      'osMachine',
    ]),
    javascriptStack: pick(report.javascriptStack, ['message', 'stack']),
    nativeStack: report.nativeStack,
    javascriptHeap: report.javascriptHeap,
    resourceUsage: report.resourceUsage,
    uvthreadResourceUsage: report.uvthreadResourceUsage,
  });
}

export function nativeCrashDetails(value: unknown) {
  return bounded(
    pick(value, [
      'incident',
      'captureTime',
      'procName',
      'pid',
      'procLaunch',
      'procPath',
      'parentProc',
      'parentPid',
      'uptime',
      'osVersion',
      'bundleInfo',
      'translated',
      'cpuType',
      'exception',
      'termination',
      'asi',
      'lastExceptionBacktrace',
      'faultingThread',
      'threads',
      'usedImages',
      'vmSummary',
      'vmregioninfo',
    ]),
  );
}
