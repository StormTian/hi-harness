import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { ChannelError, type ChannelSyncStatus, type Event } from '@hi-harness/contracts';

interface Options {
  cli: string;
  groupId: string;
  keys: string[];
  filters: string[];
  decode(value: unknown): Event;
  env: NodeJS.ProcessEnv;
  profile: string;
  signal: AbortSignal;
  checkAccount(): Promise<void>;
  publish(event: Event): Promise<void>;
  online(connected: boolean): void;
  repair(): void;
  report(status: ChannelSyncStatus): void;
}

// DWS 的失败输出可包含凭据上下文，只提取决定能否重试及等待时间的字段。
function retryPolicy(stderr: string) {
  const offset = stderr.indexOf('{');
  if (offset >= 0) {
    try {
      const { error } = JSON.parse(stderr.slice(offset));
      const seconds = Number(error?.retry_after_seconds);
      const next = Date.parse(error?.next_retry_at ?? '');
      return {
        limit: error?.retryable === false ? 0 : error?.retryable === true ? 2 : 1,
        wait: Math.max(
          Number.isFinite(seconds) ? seconds * 1000 : 0,
          Number.isFinite(next) ? next - Date.now() : 0,
          0,
        ),
      };
    } catch {
      /* 有些 CLI 版本只输出文本错误。 */
    }
  }
  return { limit: 1, wait: 0 };
}

export async function listenEvents(o: Options) {
  let failures = 0;
  while (!o.signal.aborted) {
    const runId = randomUUID(),
      startedAt = new Date().toISOString();
    function report(phase: string, state: ChannelSyncStatus['state'] = 'running', error?: string) {
      const now = new Date().toISOString();
      o.report({
        groupId: o.groupId,
        runId,
        state,
        phase,
        startedAt,
        lastProgressAt: now,
        ...(state === 'running' ? {} : { endedAt: now }),
        ...(error ? { error } : {}),
      });
    }
    let ready = false,
      online = false,
      stderr = '',
      attempts = 0;
    let code: number | null = null;
    function connected(value: boolean) {
      if (online === value) return;
      online = value;
      o.online(value);
      report(value ? 'stream.connected' : 'stream.reconnecting');
    }
    report('stream.subscribing');
    try {
      await o.checkAccount();
      o.signal.throwIfAborted();
      const child = spawn(
        o.cli,
        [
          'event',
          'consume',
          ...o.keys,
          ...o.filters,
          '--flatten',
          '--format=ndjson',
          '--profile=' + o.profile,
        ],
        { env: o.env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const close = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      // 保持 stdin 开启；断开和切换账号时允许 DWS 退订并释放本地 consumer。
      let stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        child.stdin.end();
        child.kill('SIGTERM');
      };
      child.stdin.on('error', () => {});
      o.signal.addEventListener('abort', stop, { once: true });
      const deadline = setTimeout(stop, 90_000);
      const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const diagnostics = createInterface({ input: child.stderr, crlfDelay: Infinity });
      try {
        const consume = async () => {
          for await (const line of output) {
            o.signal.throwIfAborted();
            let event: Event;
            try {
              event = o.decode(JSON.parse(line));
            } catch {
              report('stream.invalid_message');
              o.repair();
              continue;
            }
            await o.publish(event);
          }
        };
        const status = async () => {
          for await (const line of diagnostics) {
            if (o.signal.aborted) break;
            if (
              (o.keys.length === 1 &&
                line.startsWith('[event] ready event_key=' + o.keys[0] + ' ')) ||
              line.startsWith('[event] ready event_count=' + o.keys.length + ' ')
            ) {
              clearTimeout(deadline);
              ready = true;
              report('stream.ready');
            } else if (ready && line.startsWith('[event] transport ')) {
              const state = JSON.parse(line.slice('[event] transport '.length));
              const up = state.state === 'connected' || state.state === 'idle';
              // 部分重连只观测到重连计数增加，仍需重新覆盖该时间段。
              if (up && online && state.reconnect_count > attempts) o.repair();
              attempts = state.reconnect_count ?? attempts;
              connected(up);
            } else if (line.startsWith('[event] subscription stopped ')) {
              // 只有一个 consumer 留下时不能再声称覆盖全部消息。
              stop();
            } else if (!ready) {
              stderr = (stderr + line + '\n').slice(-16_384);
            }
          }
        };
        [code] = await Promise.all([close, consume(), status()]);
      } finally {
        clearTimeout(deadline);
        o.signal.removeEventListener('abort', stop);
        if (child.exitCode === null && child.signalCode === null) stop();
        await close.catch(() => {});
        output.close();
        diagnostics.close();
      }
      if (!o.signal.aborted)
        throw new ChannelError(
          code === 2 ? 'unauthorized' : code === 4 ? 'insufficient_scope' : 'unavailable',
        );
    } catch (error) {
      o.online(false);
      if (o.signal.aborted) {
        report('stream.stopped', 'cancelled');
        return;
      }
      const reason = error instanceof ChannelError ? error.code : 'unavailable';
      report('stream.disconnected', 'failed', reason);
      if (reason === 'unauthorized' || reason === 'insufficient_scope') return;
      const policy = retryPolicy(stderr);
      if (ready) failures = 0;
      else if (++failures > policy.limit) return;
      await delay(Math.max(1000 * 2 ** failures, policy.wait), undefined, {
        signal: o.signal,
      }).catch(() => {});
    }
    if (o.signal.aborted) {
      o.online(false);
      report('stream.stopped', 'cancelled');
    }
  }
}
