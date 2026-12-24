import assert from 'node:assert/strict';
import test from 'node:test';
import { renderDiagram } from './mermaid.js';

test('Mermaid renders Chinese branches, cycles and sequence messages as passive images', () => {
  const flow = renderDiagram(
    'flowchart LR\n A["原始事件"] --> B{"分页？"}\n B -->|是| A\n click A "https://example.com"',
  );
  assert.match(flow, /^data:image\/svg\+xml;charset=utf-8,/);
  const svg = decodeURIComponent(flow);
  assert.match(svg, /原始事件/);
  assert.match(svg, /分页？/);
  assert.match(svg, />是</);
  assert.doesNotMatch(svg, /example\.com|<a\b|<script\b/);
  const sequence = decodeURIComponent(
    renderDiagram('sequenceDiagram\n U->>A: 查询事件\n A-->>U: 返回结果'),
  );
  assert.match(sequence, /查询事件.*返回结果/s);
});

test('invalid, unsupported and oversized diagrams fail without producing an image', () => {
  assert.throws(() => renderDiagram('flowchart LR\n A -->'));
  assert.throws(() => renderDiagram('pie\n "Item": 1'));
  assert.throws(() => renderDiagram('flowchart LR\n A[' + 'x'.repeat(17000) + ']'));
});
