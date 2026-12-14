import assert from 'node:assert/strict';
import test from 'node:test';
import { groundQuote } from '../dist/generation-evidence.js';

test('quotes retyped with ASCII punctuation or another letter case map back to the verbatim source', () => {
  const source = '老板问：“RSI（递归式自我改进）的定义是什么？”同事回复：详见周六分享。';
  assert.deepEqual(groundQuote('rsi(递归式自我改进)的定义是什么?', source), [
    'RSI（递归式自我改进）的定义是什么？',
  ]);
  assert.deepEqual(groundQuote('同事回复:详见周六分享.', source), ['同事回复：详见周六分享。']);
  assert.equal(groundQuote('完全不存在的伪造引文', source), undefined);
});
