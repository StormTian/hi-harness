import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ApplicationError } from '@hi-harness/contracts';
import { createSqliteV2Backend } from '../../../plugins/storage/sqlite/dist/index.js';
import { StorageManager, TopologyCoordinator } from '../dist/core/index.js';

function makeContext(agentId = 'agent-1') {
  return {
    scope: {
      tenantId: 'tenant-1',
      accountId: 'account-1',
      agentId,
    },
    principalId: 'account-1',
    requestId: 'req-1',
    traceId: 'trace-1',
  };
}

async function withManager(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hh-tx-overlay-occ-'));
  await chmod(dir, 0o700);
  const backend = await createSqliteV2Backend({
    id: 'primary',
    rootDir: path.join(dir, 'primary'),
    exclusive: true,
  });
  const topology = new TopologyCoordinator({
    configRevision: 1,
    primaryStorageId: 'primary',
    instances: [
      {
        id: 'primary',
        format: 'sqlite',
        formatVersion: 2,
        state: 'active',
        updatedAt: '2026-12-05T10:00:00.000Z',
      },
    ],
  });
  topology.registerBackend(backend);
  const manager = new StorageManager({ topology });
  try {
    return await fn(manager, makeContext());
  } finally {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe('TransactionRecorder conversation overlay order, joins, latestHumanAt, and OCC tracking', () => {
  it('preserves original array position when updating an existing conversation-work row in WriteBuffer', async () => {
    await withManager(async (manager, ctx) => {
      await manager.transaction(ctx, async (tx) => {
        await tx.put('conversation-work', {
          id: 'w-1',
          expectedRevision: null,
          value: {
            phase: 'running',
            view: { conversationId: 'conv-1', state: 'running', messageId: 'm-1', runId: 'r-1' },
          },
        });
        await tx.put('conversation-work', {
          id: 'w-2',
          expectedRevision: null,
          value: {
            phase: 'running',
            view: { conversationId: 'conv-1', state: 'running', messageId: 'm-2', runId: 'r-2' },
          },
        });
      });

      const observedIds = await manager.transaction(ctx, async (tx) => {
        const before = await tx.conversationRows({ kind: 'work', conversationId: 'conv-1' });
        assert.deepEqual(
          before.map((r) => r.id),
          ['w-1', 'w-2'],
        );

        // Update w-1 (originally at index 0) in WriteBuffer -> must remain at index 0, NOT move to end!
        await tx.put('conversation-work', {
          id: 'w-1',
          expectedRevision: before[0].revision,
          value: {
            phase: 'running',
            view: {
              conversationId: 'conv-1',
              state: 'running',
              messageId: 'm-1',
              runId: 'r-1-updated',
            },
          },
        });

        const after = await tx.conversationRows({ kind: 'work', conversationId: 'conv-1' });
        assert.equal(after[0].value.view.runId, 'r-1-updated');
        return after.map((r) => r.id);
      });

      assert.deepEqual(observedIds, ['w-1', 'w-2']);
    });
  });

  it('applies merged messages/work overlays to joined deliveries and runs queries', async () => {
    await withManager(async (manager, ctx) => {
      await manager.transaction(ctx, async (tx) => {
        await tx.put('conversation-messages', {
          id: 'm-1',
          expectedRevision: null,
          value: { conversationId: 'conv-1', messageId: 'm-1', seq: 1, role: 'user' },
        });
        await tx.put('conversation-messages', {
          id: 'm-2',
          expectedRevision: null,
          value: { conversationId: 'conv-1', messageId: 'm-2', seq: 2, role: 'user' },
        });
        await tx.put('conversation-deliveries', {
          id: 'd-1',
          expectedRevision: null,
          value: { messageId: 'm-1', status: 'sent' },
        });
        await tx.put('conversation-deliveries', {
          id: 'd-2',
          expectedRevision: null,
          value: { messageId: 'm-2', status: 'sent' },
        });
        await tx.put('conversation-work', {
          id: 'w-1',
          expectedRevision: null,
          value: {
            phase: 'running',
            view: { conversationId: 'conv-1', state: 'running', messageId: 'm-1', runId: 'r-1' },
          },
        });
        await tx.put('conversation-run-index', {
          id: 'r-1',
          expectedRevision: null,
          value: 'conv-1',
        });
        await tx.put('conversation-run-index', {
          id: 'r-2',
          expectedRevision: null,
          value: 'conv-1',
        });
      });

      await manager.transaction(ctx, async (tx) => {
        // Delete m-1 in WriteBuffer -> committed delivery d-1 must be hidden from deliveries join!
        await tx.delete('conversation-messages', 'm-1');
        const deliveries = await tx.conversationRows({
          kind: 'deliveries',
          conversationId: 'conv-1',
        });
        assert.deepEqual(
          deliveries.map((d) => d.id),
          ['d-2'],
        );

        // Update work w-1 so it points to r-2 instead of r-1:
        // includeRunIds: [] returns runs NOT associated with any work row -> r-1 becomes visible and r-2 becomes hidden!
        const existingWork = await tx.get('conversation-work', 'w-1');
        await tx.put('conversation-work', {
          id: 'w-1',
          expectedRevision: existingWork.revision,
          value: {
            phase: 'running',
            view: { conversationId: 'conv-1', state: 'running', messageId: 'm-2', runId: 'r-2' },
          },
        });
        const unassociatedRuns = await tx.conversationRows({
          kind: 'runs',
          conversationId: 'conv-1',
          includeRunIds: [],
        });
        assert.deepEqual(
          unassociatedRuns.map((r) => r.id),
          ['r-1'],
        );
      });
    });
  });

  it('reveals the runner-up human message when latestHumanAt deletes the latest human message in WriteBuffer', async () => {
    await withManager(async (manager, ctx) => {
      await manager.transaction(ctx, async (tx) => {
        await tx.put('conversation-messages', {
          id: 'msg-1',
          expectedRevision: null,
          value: {
            conversationId: 'conv-1',
            messageId: 'msg-1',
            seq: 1,
            role: 'user',
            createdAt: '2026-12-05T10:00:00.000Z',
          },
        });
        await tx.put('conversation-messages', {
          id: 'msg-2',
          expectedRevision: null,
          value: {
            conversationId: 'conv-1',
            messageId: 'msg-2',
            seq: 2,
            role: 'user',
            createdAt: '2026-12-05T11:00:00.000Z',
          },
        });
      });

      const runnerUp = await manager.transaction(ctx, async (tx) => {
        await tx.delete('conversation-messages', 'msg-2');
        return tx.conversationRows({
          kind: 'messages',
          conversationId: 'conv-1',
          latestHumanAt: true,
        });
      });
      assert.equal(runnerUp.length, 1);
      assert.equal(runnerUp[0].id, 'msg-1');
    });
  });

  it('detects OCC conflicts on getConversationRuns (including misses), conversationRows, and lastConversationMessageSeq', async () => {
    await withManager(async (manager, ctx) => {
      // 1. getConversationRuns miss -> concurrent insert of that run causes OCC conflict!
      await assert.rejects(
        () =>
          manager.transaction(ctx, async (tx) => {
            const runs = await tx.getConversationRuns(['run-miss-1']);
            assert.equal(runs.length, 0);

            // Concurrent transaction inserts run-miss-1 on the same stream.
            await manager.transaction(ctx, async (otherTx) => {
              await otherTx.put('conversation-run-details', {
                id: 'run-miss-1',
                expectedRevision: null,
                value: { run: { runId: 'run-miss-1', status: 'running' } },
              });
            });

            await tx.put('conversation-views', {
              id: 'view-after-miss',
              expectedRevision: null,
              value: { purpose: 'main' },
            });
          }),
        (err) => err instanceof ApplicationError && err.code === 'conflict',
      );

      // 2. lastConversationMessageSeq -> concurrent message append on same stream causes OCC conflict!
      await assert.rejects(
        () =>
          manager.transaction(ctx, async (tx) => {
            const lastSeq = await tx.lastConversationMessageSeq('conv-occ');
            assert.equal(lastSeq, 0);

            await manager.transaction(ctx, async (otherTx) => {
              await otherTx.put('conversation-messages', {
                id: 'msg-concurrent-1',
                expectedRevision: null,
                value: {
                  conversationId: 'conv-occ',
                  messageId: 'msg-concurrent-1',
                  seq: 1,
                  role: 'user',
                },
              });
            });

            await tx.put('conversation-messages', {
              id: 'msg-tx-1',
              expectedRevision: null,
              value: {
                conversationId: 'conv-occ',
                messageId: 'msg-tx-1',
                seq: lastSeq + 1,
                role: 'user',
              },
            });
          }),
        (err) => err instanceof ApplicationError && err.code === 'conflict',
      );

      // 3. conversationRows range read -> concurrent mutation on same stream causes OCC conflict!
      await assert.rejects(
        () =>
          manager.transaction(ctx, async (tx) => {
            const rows = await tx.conversationRows({
              kind: 'messages',
              conversationId: 'conv-occ',
            });
            assert.equal(rows.length, 1);

            await manager.transaction(ctx, async (otherTx) => {
              await otherTx.put('conversation-messages', {
                id: 'msg-concurrent-2',
                expectedRevision: null,
                value: {
                  conversationId: 'conv-occ',
                  messageId: 'msg-concurrent-2',
                  seq: 2,
                  role: 'user',
                },
              });
            });

            await tx.put('conversation-views', {
              id: 'view-after-range',
              expectedRevision: null,
              value: { purpose: 'main' },
            });
          }),
        (err) => err instanceof ApplicationError && err.code === 'conflict',
      );
    });
  });

  it('supports creations, views.recentSidechats, and messages.cardResponseRunIds in both SQLite and WriteBuffer overlay', async () => {
    await withManager(async (manager, ctx) => {
      await manager.transaction(ctx, async (tx) => {
        await tx.put('conversation-creations', {
          id: 'cr-1',
          expectedRevision: null,
          value: 'conv-a',
        });
        await tx.put('conversation-views', {
          id: 'sc-1',
          expectedRevision: null,
          value: { purpose: 'history', createdAt: '2026-01-01T00:00:00.000Z' },
        });
        await tx.put('conversation-views', {
          id: 'sc-archived',
          expectedRevision: null,
          value: {
            purpose: 'history',
            createdAt: '2026-01-02T00:00:00.000Z',
            sidechatArchived: true,
          },
        });
        await tx.put('conversation-views', {
          id: 'sc-external',
          expectedRevision: null,
          value: {
            purpose: 'history',
            createdAt: '2026-01-02T00:00:00.000Z',
            sidechatOrigin: 'external',
          },
        });
        await tx.put('conversation-messages', {
          id: 'msg-card-1',
          expectedRevision: null,
          value: {
            conversationId: 'conv-a',
            messageId: 'msg-card-1',
            seq: 1,
            role: 'user',
            cardResponse: { runId: 'run-1' },
          },
        });
      });

      // Committed SQLite path + uncommitted WriteBuffer overlay path
      await manager.transaction(ctx, async (tx) => {
        await tx.put('conversation-creations', {
          id: 'cr-2',
          expectedRevision: null,
          value: 'conv-b',
        });
        const creations = await tx.conversationRows({
          kind: 'creations',
          conversationIds: ['conv-a', 'conv-b', 'conv-missing'],
        });
        assert.deepEqual(creations.map((r) => r.value).sort(), ['conv-a', 'conv-b']);

        await tx.put('conversation-views', {
          id: 'sc-2',
          expectedRevision: null,
          value: { purpose: 'history', createdAt: '2026-01-03T00:00:00.000Z' },
        });
        await tx.put('conversation-views', {
          id: 'sc-2b',
          expectedRevision: null,
          value: { purpose: 'history', createdAt: '2026-01-03T00:00:00.000Z' },
        });
        const recent = await tx.conversationRows({
          kind: 'views',
          recentSidechats: {},
        });
        assert.deepEqual(
          recent.map((r) => r.id),
          ['sc-2', 'sc-2b', 'sc-1'],
        );
        const paged = await tx.conversationRows({
          kind: 'views',
          recentSidechats: {
            before: { createdAt: '2026-01-03T00:00:00.000Z', id: 'sc-2' },
          },
        });
        assert.deepEqual(
          paged.map((r) => r.id),
          ['sc-2b', 'sc-1'],
        );
        const single = await tx.conversationRows({
          kind: 'views',
          recentSidechats: { onlyId: 'sc-1' },
        });
        assert.deepEqual(
          single.map((r) => r.id),
          ['sc-1'],
        );

        await tx.put('conversation-messages', {
          id: 'msg-card-2',
          expectedRevision: null,
          value: {
            conversationId: 'conv-a',
            messageId: 'msg-card-2',
            seq: 2,
            role: 'user',
            cardResponse: { runId: 'run-2' },
          },
        });
        const cardRows = await tx.conversationRows({
          kind: 'messages',
          cardResponses: true,
          cardResponseRunIds: ['run-1', 'run-2'],
        });
        assert.deepEqual(
          cardRows.map((r) => r.id),
          ['msg-card-1', 'msg-card-2'],
        );
        const filteredCardRows = await tx.conversationRows({
          kind: 'messages',
          cardResponses: true,
          cardResponseRunIds: ['run-2'],
        });
        assert.deepEqual(
          filteredCardRows.map((r) => r.id),
          ['msg-card-2'],
        );
      });

      // Pure committed SQLite path (no overlay)
      const committed = await manager.transaction(ctx, async (tx) => ({
        creations: await tx.conversationRows({
          kind: 'creations',
          conversationIds: ['conv-a', 'conv-b'],
        }),
        recent: await tx.conversationRows({
          kind: 'views',
          recentSidechats: {
            before: { createdAt: '2026-01-03T00:00:00.000Z', id: 'sc-2' },
          },
        }),
        cards: await tx.conversationRows({
          kind: 'messages',
          cardResponses: true,
          cardResponseRunIds: ['run-2'],
        }),
      }));
      assert.deepEqual(committed.creations.map((r) => r.value).sort(), ['conv-a', 'conv-b']);
      assert.deepEqual(
        committed.recent.map((r) => r.id),
        ['sc-2b', 'sc-1'],
      );
      assert.deepEqual(
        committed.cards.map((r) => r.id),
        ['msg-card-2'],
      );
    });
  });

  it('treats delete-and-reinsert conversation-work puts as appended insertions matching post-commit SQLite order', async () => {
    await withManager(async (manager, ctx) => {
      const convId = 'conv-work-reinsert';
      // Seed three ordered work rows: work-1 (oldest) -> work-2 (anchor) -> work-3 (latest).
      await manager.transaction(ctx, async (tx) => {
        await tx.put('conversation-work', {
          id: 'work-1',
          expectedRevision: null,
          value: {
            phase: 'settled',
            view: {
              conversationId: convId,
              messageId: 'm-1',
              runId: 'run-1',
              state: 'cancelled',
              updatedAt: '2026-12-08T01:00:00.000Z',
            },
          },
        });
        await tx.put('conversation-work', {
          id: 'work-2',
          expectedRevision: null,
          value: {
            phase: 'settled',
            view: {
              conversationId: convId,
              messageId: 'm-2',
              runId: 'run-2',
              state: 'succeeded',
              updatedAt: '2026-12-08T02:00:00.000Z',
            },
          },
        });
        await tx.put('conversation-work', {
          id: 'work-3',
          expectedRevision: null,
          value: {
            phase: 'settled',
            view: {
              conversationId: convId,
              messageId: 'm-3',
              runId: 'run-3',
              state: 'succeeded',
              updatedAt: '2026-12-08T03:00:00.000Z',
            },
          },
        });
      });

      // Delete and recreate the oldest row (`work-1`) in one transaction: commit emits
      // record.delete('work-1') followed by record.put('work-1'), placing it after work-2 and work-3.
      const inTx = await manager.transaction(ctx, async (tx) => {
        await tx.delete('conversation-work', 'work-1');
        await tx.put('conversation-work', {
          id: 'work-1',
          expectedRevision: null,
          value: {
            phase: 'settled',
            view: {
              conversationId: convId,
              messageId: 'm-1-recreated',
              runId: 'run-1-recreated',
              state: 'cancelled',
              updatedAt: '2026-12-08T04:00:00.000Z',
            },
          },
        });

        const windowRows = await tx.conversationRows({
          kind: 'work',
          conversationId: convId,
          windowMessageIds: ['unrelated-msg'],
        });
        const historyExceptions = await tx.conversationRows({
          kind: 'work',
          conversationId: convId,
          historyExceptionsAfter: 'work-2',
        });
        const allWork = await tx.conversationRows({
          kind: 'work',
          conversationId: convId,
        });
        return { windowRows, historyExceptions, allWork };
      });

      // Immediately after commit, pure SQLite queries (zero overlay) MUST return identical rows & order!
      const postCommit = await manager.transaction(ctx, async (tx) => ({
        windowRows: await tx.conversationRows({
          kind: 'work',
          conversationId: convId,
          windowMessageIds: ['unrelated-msg'],
        }),
        historyExceptions: await tx.conversationRows({
          kind: 'work',
          conversationId: convId,
          historyExceptionsAfter: 'work-2',
        }),
        allWork: await tx.conversationRows({
          kind: 'work',
          conversationId: convId,
        }),
      }));

      assert.deepEqual(
        inTx.allWork.map((r) => r.id),
        ['work-2', 'work-3', 'work-1'],
      );
      assert.deepEqual(
        inTx.windowRows.map((r) => r.id),
        ['work-1'],
      );
      assert.deepEqual(
        inTx.historyExceptions.map((r) => r.id),
        ['work-1'],
      );
      assert.deepEqual(inTx.allWork, postCommit.allWork);
      assert.deepEqual(inTx.windowRows, postCommit.windowRows);
      assert.deepEqual(inTx.historyExceptions, postCommit.historyExceptions);
    });
  });
});
