import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatMessage, ConversationArtifact } from '@hi-harness/contracts';
import { ArtifactPreviewContent, artifactsByMessage } from './artifact-cards.js';

const artifact: ConversationArtifact = {
  id: 'artifact',
  runId: 'run-1',
  type: 'doc',
  subtype: 'md',
  title: '项目周报',
  summary: '已完成的结果',
  path: '/workspace/report.md',
  createdAt: '2026-11-11T00:00:00Z',
};

test('speak replies carry their Run in source and keep artifacts below the final reply', () => {
  const query: ChatMessage = {
    id: 'query',
    role: 'user',
    text: 'Write a story',
    runId: artifact.runId!,
    createdAt: artifact.createdAt,
  };
  const reply: ChatMessage = {
    id: 'reply',
    role: 'assistant',
    text: 'Story ready',
    createdAt: artifact.createdAt,
    source: { kind: 'speak', conversationId: 'chat', runId: artifact.runId! },
  };
  const messages = [
    query,
    reply,
    { ...query, id: 'steer' },
    { ...reply, id: 'final' },
    { ...query, id: 'next-query', runId: 'next-run' },
  ];
  assert.deepEqual([...artifactsByMessage(messages, [artifact]).keys()], ['final']);
  // A report from another conversation must not borrow the source Run's artifacts.
  assert.equal(
    artifactsByMessage([{ ...reply, source: { ...reply.source!, kind: 'goal' } }], [artifact]).size,
    0,
  );
});

test('HTML previews isolate the document from the desktop host', () => {
  const html = renderToStaticMarkup(
    <ArtifactPreviewContent preview={{ kind: 'html', content: '<h1>Report</h1>' }} title="产物" />,
  );
  assert.match(html, /sandbox=""/);
  assert.match(html, /Content-Security-Policy/);
  assert.doesNotMatch(html, /allow-scripts|allow-same-origin/);
});
