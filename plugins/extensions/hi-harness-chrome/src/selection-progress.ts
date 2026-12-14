import type { GatewayClient } from '@hi-harness/client-sdk';
import type { TurnView } from '@hi-harness/contracts';

type ActiveTurn = { messageId: string; runId?: string; state: 'working' | 'waiting' | 'stopping' };

/** Only unfinished turns can keep a page annotation alive. Both IDs matter for steered messages. */
export function selectionTurn(turn: TurnView): ActiveTurn | undefined {
  if (!['queued', 'starting', 'running', 'awaiting_approval', 'cancelling'].includes(turn.state))
    return;
  return {
    messageId: turn.messageId,
    ...(turn.runId ? { runId: turn.runId } : {}),
    state:
      turn.state === 'cancelling'
        ? 'stopping'
        : turn.state === 'running' || turn.state === 'starting'
          ? 'working'
          : 'waiting',
  };
}

export async function cancelSelectionTurn(
  gateway: Pick<GatewayClient, 'cancel'>,
  conversationId: string,
  selection: { messageId: string; runId?: string },
  turns: readonly TurnView[],
) {
  const target = turns.find(
    (t) =>
      t.conversationId === conversationId &&
      selectionTurn(t) &&
      (t.messageId === selection.messageId || (selection.runId && t.runId === selection.runId)),
  );
  if (!target) return { state: 'done' };
  if (target.state === 'cancelling') return { state: 'stopping' };
  const cancelled = await gateway.cancel(conversationId, target.turnId);
  return { state: selectionTurn(cancelled) ? 'stopping' : 'done' };
}

export async function watchSelectionTurns(
  gateway: Pick<GatewayClient, 'connect'>,
  conversationId: string,
  baseline: { cursor: string; turns: TurnView[] },
  notify: (value: unknown) => Promise<void>,
  signal: AbortSignal,
) {
  const active = new Map<string, ActiveTurn>();
  for (const turn of baseline.turns) {
    const item = selectionTurn(turn);
    if (item) active.set(turn.turnId, item);
  }
  const publish = () => notify({ turns: [...active.values()] });
  if (signal.aborted) return;
  await publish();
  if (signal.aborted || !active.size) return;
  let done!: () => void, fail!: (error: Error) => void;
  const finished = new Promise<void>((resolve, reject) => {
    done = resolve;
    fail = reject;
  });
  signal.addEventListener('abort', done, { once: true });
  const sub = gateway.connect({
    cursor: baseline.cursor,
    reconnect: false,
    onState: (state) => {
      if (state === 'disconnected' && !signal.aborted) fail(Error('offline'));
    },
    onError: fail,
    async onEvent(event) {
      if (signal.aborted || event.type !== 'change' || event.change.type !== 'turn.updated') return;
      const turn = event.change.turn;
      if (turn.conversationId !== conversationId) return;
      const previous = active.get(turn.turnId),
        next = selectionTurn(turn);
      if (previous?.state === next?.state && previous?.runId === next?.runId) return;
      if (next) active.set(turn.turnId, next);
      else active.delete(turn.turnId);
      await publish();
      if (!active.size) done();
    },
  });
  try {
    await finished;
  } finally {
    signal.removeEventListener('abort', done);
    sub.close();
  }
}
