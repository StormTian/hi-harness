import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chatInlineImagePath } from '@hi-harness/client-sdk';
import { MessageBubble } from '../dist/ui/components/chat.js';
import { extractMedia } from '../dist/runtime.js';

test('assistant images stay in prose, apart from attachments and code examples', () => {
  const source = { conversationId: 'chat', messageId: 'reply:1' };
  const path = chatInlineImagePath(source.conversationId, source.messageId, 0);
  const other = chatInlineImagePath(source.conversationId, 'reply:2', 0);
  const image = '![Diagram](' + path + ')';
  const media = extractMedia({
    text: [
      'Before ' + image + ' after',
      '~~~md',
      image,
      '~~~',
      '`' + image + '`',
      '![Another](' + other + ')',
      '![Remote](https://example.org/file.png)',
      '![Loading](/Users/example/chart',
    ].join('\n'),
    attachments: [{ attachmentId: 'a', name: 'notes.pdf', kind: 'file' }],
  });
  assert.deepEqual(
    media.items.map((item) => item.name),
    ['notes.pdf'],
  );
  const requested = [];
  const inlineImages = {
    ...source,
    render: (path, alt) => {
      requested.push(path);
      return createElement('button', null, alt);
    },
  };
  const render = (role) =>
    renderToStaticMarkup(createElement(MessageBubble, { role, text: media.text, inlineImages }));
  const html = render('assistant');
  assert.match(html, /Before <button>Diagram<\/button> after/);
  assert.ok(html.includes(image));
  assert.ok(html.includes('Loading'));
  assert.doesNotMatch(html, /\/Users\/example|example\.org|reply%3A2/);
  assert.ok(render('user').includes(image));
  assert.deepEqual(requested, [path]);
});

test('assistant bubbles render GFM while user input and code remain literal', () => {
  const text = [
    '###### Details',
    '',
    '看**“中文”**。~~_old_~~',
    'next',
    '',
    '3. start',
    '   - [x] done',
    '   - [ ] todo',
    '4. finish',
    '',
    '> quote',
    '',
    '---',
    '',
    '| A | B |',
    '|:--|--:|',
    '| 1 | 2 |',
    '',
    '```js',
    '**literal**',
    '```',
    '',
    '`line`<br/>next',
    '',
    '[Guide](https://example.org) https://example.org/help',
    '[ignored](javascript:alert(1)) [file](/private/path)',
    '',
    '<script>alert(1)</script>',
  ].join('\n');
  const render = (role) => renderToStaticMarkup(createElement(MessageBubble, { role, text }));
  const html = render('assistant');
  assert.match(html, /<h6>Details<\/h6>/);
  assert.match(html, /<strong>“中文”<\/strong>。<del><em>old<\/em><\/del><br\/>\s*next/);
  assert.match(html, /<ol start="3">[\s\S]*?<ul class="contains-task-list">/);
  assert.equal(html.match(/type="checkbox" disabled=""/g)?.length, 2);
  assert.match(html, /<blockquote>[\s\S]*?quote[\s\S]*?<hr\/>/);
  assert.match(html, /<td style="text-align:right">2<\/td>/);
  assert.match(html, /<pre><code class="language-js">\*\*literal\*\*/);
  assert.match(html, /<code>line<\/code><br\/>next/);
  assert.equal(html.match(/<a href="https:/g)?.length, 2);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script|javascript:|\/private\/path/);
  const user = render('user');
  assert.match(user, /###### Details/);
  assert.doesNotMatch(user, /<table|<strong>|<a |<h6>/);
});

test('standalone breaks stay visible before prose without enabling arbitrary HTML', () => {
  const text = '<br>\n<BR />\nnext\n\n<br class="ignored">\n\n`<br>`';
  const html = renderToStaticMarkup(createElement(MessageBubble, { role: 'assistant', text }));
  assert.match(html, /<br\/>\s*<br\/>\s*next/);
  assert.match(html, /&lt;br class=/);
  assert.match(html, /<code>&lt;br&gt;<\/code>/);
});

test('footnote navigation and accessible labels stay within each reply', () => {
  const reply = () =>
    createElement(MessageBubble, { role: 'assistant', text: 'Note[^a]\n\n[^a]: Details' });
  const html = renderToStaticMarkup(createElement('div', null, reply(), reply()));
  const ids = Array.from(html.matchAll(/ id="([^"]+)"/g), (match) => match[1]);
  assert.equal(ids.length, 6);
  assert.equal(new Set(ids).size, ids.length);
  for (const match of html.matchAll(/(?:href="#|aria-describedby=")([^"]+)"/g)) {
    assert.ok(ids.includes(match[1]));
  }
  assert.equal(html.match(/aria-describedby=/g)?.length, 2);
});

test('a repeated footnote reference cannot collide with a label ending in -2', () => {
  const html = renderToStaticMarkup(
    createElement(MessageBubble, {
      role: 'assistant',
      text: 'A[^a] B[^a] C[^a-2]\n\n[^a]: One\n[^a-2]: Two',
    }),
  );
  const ids = Array.from(html.matchAll(/ id="([^"]+)"/g), (match) => match[1]);
  assert.equal(ids.length, 6);
  assert.equal(new Set(ids).size, ids.length);
  const targets = Array.from(html.matchAll(/href="#([^"]+)"/g), (match) => match[1]);
  assert.equal(targets.length, 6);
  assert.deepEqual(targets.slice(3), ids.slice(0, 3));
  assert.deepEqual(targets.slice(0, 3), [ids[4], ids[4], ids[5]]);
});
