import { AsyncLocalStorage } from 'node:async_hooks';
import { ApplicationError } from '@hi-harness/contracts';
import { KeyedSerialQueue } from './serial-queue.js';
import type { StreamKey } from './stream-key.js';

/**
 * Per-`streamKey` in-memory FIFO serial lock.
 * Guarantees same-stream isolation and ordering (`Primary write === cache update === queue enqueue`)
 * without blocking unrelated streamKeys or holding locks across peer I/O.
 */
export class StreamLockManager {
  private readonly queue = new KeyedSerialQueue<StreamKey>();
  private readonly heldStreams = new AsyncLocalStorage<ReadonlySet<StreamKey>>();

  async runExclusive<T>(streamKey: StreamKey, fn: () => Promise<T> | T): Promise<T> {
    const held = this.heldStreams.getStore();
    if (held?.has(streamKey)) {
      throw new ApplicationError(
        'internal',
        `nested_stream_lock: reentrant lock acquisition on stream "${streamKey}"`,
      );
    }

    return this.queue.run(streamKey, () => {
      const nextHeld = new Set<StreamKey>(held);
      nextHeld.add(streamKey);
      return this.heldStreams.run(nextHeld, () => fn());
    });
  }

  /** Returns true when the current async execution context already holds `streamKey`. */
  isHeld(streamKey: StreamKey): boolean {
    return Boolean(this.heldStreams.getStore()?.has(streamKey));
  }

  /** Count of streamKeys with active or queued work. */
  get activeCount(): number {
    return this.queue.activeCount;
  }
}
