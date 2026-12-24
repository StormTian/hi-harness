import { attachmentImage } from '../chat-image.js';
import { attachmentMarkdown } from '../attachments.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageMarkdown } from './message-markdown.js';
import { UserMessage } from './message-reference-chips.js';
import type { ChatAttachmentView } from '@hi-harness/contracts';

function renderUser(text: string, attachments: ChatAttachmentView[] = []) {
  return renderToStaticMarkup(
    <UserMessage
      message={{ id: 'm', role: 'user', text, createdAt: '', attachments }}
      sources={[]}
      onPreview={() => assert.fail('Unexpected reference preview')}
    />,
  );
}

test('assistant Markdown renders readable structure with inert source HTML and web-only links', () => {
  const text = [
    '## 每周计划',
    '',
    '### 回顾',
    '',
    '**本周重点**与 `notes.md`。',
    '',
    '- 整理事项',
    '  1. 安排时间',
    '',
    '- [ ] 准备材料',
    '- [x] 完成回顾',
    '',
    '[参考](https://example.com/guide) 和 http://example.com/notes',
    '',
    '[本地文件](../notes.md) [命令](javascript:alert(1))',
    '',
    '![行程示意](https://example.com/route.png)',
    '',
    '```sh',
    'printf "<计划>"',
    '  keep_indentation',
    '```',
    '',
    '```',
    'plain block',
    '```',
    '',
    '| 事项 | 时间 |',
    '| --- | --- |',
    '| 整理 | 周五 |',
    '',
    '<script>alert("source")</script>',
  ].join('\n');
  const html = renderToStaticMarkup(<MessageMarkdown text={text} />);
  assert.match(html, /<h2>每周计划<\/h2>/);
  assert.match(html, /<h3>回顾<\/h3>/);
  assert.match(html, /<strong>本周重点<\/strong>/);
  assert.match(html, /<code>notes\.md<\/code>/);
  assert.match(html, /<ol>\s*<li>安排时间<\/li>/);
  assert.equal((html.match(/type="checkbox" disabled=""/g) ?? []).length, 2);
  assert.match(html, /type="checkbox" disabled="" checked=""/);
  assert.equal((html.match(/<a /g) ?? []).length, 2);
  assert.match(html, /href="https:\/\/example\.com\/guide"/);
  assert.match(html, /href="http:\/\/example\.com\/notes"/);
  assert.match(html, /本地文件.*命令/);
  assert.match(html, /行程示意/);
  assert.doesNotMatch(html, /<img|target=|javascript:|route\.png/);
  // Fenced blocks render a header with the language label and a copy action,
  // and highlighted spans for a registered language.
  assert.match(html, /<span class="code-block-language">sh<\/span>/);
  assert.match(html, /<span class="code-block-language">text<\/span>/);
  assert.match(html, /class="code-block-copy"/);
  assert.match(html, /复制代码/);
  assert.match(html, /class="hljs language-sh"/);
  assert.match(html, /<span class="hljs-built_in">printf<\/span>/);
  assert.match(html, /keep_indentation/);
  assert.match(html, /plain block/);
  assert.doesNotMatch(html, /class="hljs language-plain"/);
  assert.match(html, /class="markdown-table"><table>/);
  assert.match(html, /<td>周五<\/td>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test('relative, protocol-relative, control-character and file-scheme links cannot reveal files', () => {
  const html = renderToStaticMarkup(
    <MessageMarkdown
      text={[
        '[相对](../report.md)',
        '[网络](//server/report.md)',
        '[编码网络](/%2Fserver/report.md)',
        '[控制字符](/Users/example/%00report.md)',
        '[文件协议](file:///Users/example/report.md)',
      ].join(' ')}
    />,
  );
  assert.doesNotMatch(html, /<button |<a |href=/);
  assert.match(html, /相对.*网络.*编码网络.*控制字符.*文件协议/);
});

test('local attachment paths survive spaces and Markdown delimiters without formatting user text', () => {
  const path = '/workspace/.hh-attachments/688EB6B5-B5FE-4DA7-B8F8-059093E78E32/图片 [x](y)#?%.gif';
  const text =
    '**literal**\n\n' + attachmentMarkdown({ path, name: '图片 [x](y)#?%.gif', kind: 'image' });
  const html = renderUser(text);
  assert.match(html, /\*\*literal\*\*/);
  assert.doesNotMatch(html, /<strong>/);
  assert.ok(html.includes('data-image-path="' + path.replaceAll('&', '&amp;') + '"'));
  assert.match(html, /放大预览/);
  const assistant = renderToStaticMarkup(
    <MessageMarkdown text={attachmentMarkdown({ path, name: '结果', kind: 'image' })} />,
  );
  assert.match(assistant, /data-image-path=/);
  const invalid = renderUser('![example](</workspace/.hh-attachments/not-an-id/p.png>)');
  assert.doesNotMatch(invalid, /class="chat-image"|data-image-path=/);
  const untrusted = renderToStaticMarkup(
    <MessageMarkdown text="![bad](file:///etc/password) ![remote](https://example.com/a.png)" />,
  );
  assert.doesNotMatch(untrusted, /data-image-path=|<img/);
});

test('a phone image renders once with either a local attachment line or just the uploaded ID', () => {
  const attachmentId = '45cd39a1-ef17-40ae-82c7-b5c8da4ea097';
  const image = { attachmentId, name: 'camera.png', kind: 'image' as const };
  const path = '/Application Support/agent/.hh-attachments/' + attachmentId + '/camera.png';
  const render = (text: string) => renderUser(text, [image]);
  const local = render('See below\n' + attachmentMarkdown({ ...image, path }));
  assert.equal(local.match(/class="chat-image"/g)?.length, 1);
  assert.ok(local.includes('data-image-path="' + path + '"'));
  const route = '/v1/chat/attachments/' + attachmentId + '/content';
  assert.equal(attachmentImage({ path })?.route, route);
  assert.equal(attachmentImage(image)?.route, route);
  const projected = render('');
  assert.equal(projected.match(/class="chat-image"/g)?.length, 1);
  assert.match(projected, /camera\.png/);
  assert.doesNotMatch(projected, /data-image-path=/);
  assert.equal(render('Literal path: ' + path).match(/class="chat-image"/g)?.length, 1);
  assert.doesNotMatch(
    renderUser('', [{ ...image, attachmentId: 'not-an-id' }]),
    /class="chat-image"/,
  );
  for (const bad of ['//share' + path, path + '/../other.png', path + '%00']) {
    assert.doesNotMatch(renderUser('![bad](<' + bad + '>)'), /class="chat-image"|data-image-path=/);
  }
});

test('assistant file images use only the mapped reply resource and never a native file action', () => {
  const target = 'file:///work/图%20A.png';
  const text = [
    '![Diagram](' + target + ')',
    '[Location](' + target + ')',
    '![Unmapped](file:///outside/other.png)',
    '![Injected](/v1/chat/conversations/other/messages/m/inline-images/0)',
    '\x60![Example](' + target + ')\x60',
  ].join('\n\n');
  const imageSource = {
    conversationId: 'c',
    messageId: 'm',
    images: [{ url: new URL(target).href, index: 1 }],
  };
  const html = renderToStaticMarkup(
    <MessageMarkdown text={text} assistantMessage imageSource={imageSource} />,
  );
  assert.equal(html.match(/class="chat-image"/g)?.length, 1);
  assert.match(html, /Location/);
  assert.match(html, /Unmapped/);
  assert.match(html, /Injected/);
  assert.match(html, /<code>!\[Example\]/);
  assert.doesNotMatch(html, /data-image-path=|markdown-file-link|href=|src="file:/);
  for (const message of [
    <MessageMarkdown key="unmapped" text={text} assistantMessage />,
    <MessageMarkdown key="non-assistant" text={text} imageSource={imageSource} />,
  ]) {
    assert.doesNotMatch(renderToStaticMarkup(message), /class="chat-image"|data-image-path=/);
  }
});

test('an absolute path in an assistant reply requires a matching Gateway entry', () => {
  const text = '![Diagram](</work/图 A.png>) ![Unknown](/outside/file.png)';
  const source = {
    conversationId: 'c',
    messageId: 'm',
    images: [{ url: '/work/图 A.png', index: 2 }],
  };
  const html = renderToStaticMarkup(
    <MessageMarkdown text={text} assistantMessage imageSource={source} />,
  );
  assert.equal(html.match(/class="chat-image"/g)?.length, 1);
  assert.match(html, /Unknown/);
  assert.doesNotMatch(
    renderToStaticMarkup(<MessageMarkdown text={text} assistantMessage />),
    /class="chat-image"/,
  );
});

test('CJK punctuation supports emphasis without changing code or link destinations', () => {
  const text =
    '中国古代律学称之为**“往而不返”**。也称*「示例」*。 `**“原文”**` [示例](https://example.org/a_b)';
  const html = renderToStaticMarkup(<MessageMarkdown text={text} />);
  assert.ok(html.includes('称之为<strong>“往而不返”</strong>。'));
  assert.ok(html.includes('也称<em>「示例」</em>。'));
  assert.ok(html.includes('<code>**“原文”**</code>'));
  assert.ok(html.includes('href="https://example.org/a_b"'));
});

test('inline and display math coexist with prices, literal code and footnotes', () => {
  const text = [
    'Pay $5 and $10. Ratio $2:1$.[^note]',
    '$$\\frac{3}{2}$$',
    '$$\nx^2\n$$',
    '`$x$`',
    '```ts\nconst cost = "$5 and $10";\n```',
    '[^note]: Details',
  ].join('\n\n');
  const html = renderToStaticMarkup(<MessageMarkdown text={text} />);
  assert.equal((html.match(/class="katex"/g) ?? []).length, 3);
  assert.equal((html.match(/class="katex-display"/g) ?? []).length, 2);
  assert.ok(html.includes('$5 and $10'));
  assert.ok(html.includes('<code>$x$</code>'));
  // Highlighting wraps tokens in spans, so compare the code text without markup.
  const code = html.slice(html.indexOf('<pre>'), html.indexOf('</pre>')).replace(/<[^>]+>/g, '');
  assert.ok(code.includes('const cost = &quot;$5 and $10&quot;'));
  assert.ok(html.includes('data-footnote-ref'));
});

test('malformed math stays visible and untrusted TeX cannot create links or images', () => {
  const text = String.raw`$\frac{$ and $\href{https://example.org}{click}$ and $\includegraphics{https://example.org/x}$`;
  const html = renderToStaticMarkup(<MessageMarkdown text={text} />);
  assert.ok(html.includes('katex-error'));
  assert.doesNotMatch(html, /<a |<img/);
});

test('escaped prices and fenced math examples remain literal alongside real math', () => {
  const text = ['\\$5 and \\$10. $x^2$', '```math\n$x+y$\n```'].join('\n\n');
  const html = renderToStaticMarkup(<MessageMarkdown text={text} />);
  assert.equal((html.match(/class="katex"/g) ?? []).length, 1);
  assert.ok(html.includes('$5 and $10'));
  assert.ok(html.includes('<pre><code>$x+y$'));
});

for (const formula of ['2 x + 1', '3 y - 2', '2 + 3 = 5']) {
  test(`digit-leading formula renders as math: ${formula}`, () => {
    const html = renderToStaticMarkup(<MessageMarkdown text={`$${formula}$`} />);
    assert.ok(
      html.includes('<annotation encoding="application/x-tex">' + formula + '</annotation>'),
    );
  });
}

test('prices stay literal beside other prices, emphasis, inline code and escaped dollars', () => {
  for (const [source, rendered] of [
    ['$5 and $10', '$5 and $10'],
    ['$5、$10，合计$15。', '$5、$10，合计$15。'],
    ['$5 **or** $10', '$5 <strong>or</strong> $10'],
    ['Pay $5 with `fee$code$`', 'Pay $5 with <code>fee$code$</code>'],
    [String.raw`$5 and \$ in prose`, '$5 and $ in prose'],
  ] as const) {
    const html = renderToStaticMarkup(<MessageMarkdown text={source} />);
    assert.ok(html.includes('<p>' + rendered + '</p>'), source);
    assert.doesNotMatch(html, /katex/, source);
  }
});

test('a price before a formula keeps its dollar and leaves the whole formula intact', () => {
  for (const formula of ['x^2', '2 x + 1']) {
    const html = renderToStaticMarkup(<MessageMarkdown text={`$5 and $${formula}$`} />);
    assert.match(html, /<p>\$5 and <span class="katex">/);
    assert.ok(
      html.includes('<annotation encoding="application/x-tex">' + formula + '</annotation>'),
    );
    assert.equal((html.match(/class="katex"/g) ?? []).length, 1);
  }
});

test('Chinese prose keeps prices literal and adjacent formulas intact', () => {
  for (const [prefix, formula] of [
    ['$5，公式', 'x^2'],
    ['$5。', 'x^2'],
    ['$5：', '2 x + 1'],
    ['$5、$10；公式：', '3 y - 2'],
    ['$12.50，', 'x^2'],
    ['$5与', 'x^2'],
  ] as const) {
    const html = renderToStaticMarkup(<MessageMarkdown text={`${prefix}$${formula}$`} />);
    assert.ok(html.includes('<p>' + prefix + '<span class="katex">'), prefix);
    assert.ok(
      html.includes('<annotation encoding="application/x-tex">' + formula + '</annotation>'),
    );
    assert.equal((html.match(/class="katex"/g) ?? []).length, 1);
    assert.match(html, /<\/span><\/p>/);
  }
});

test('a price before wrapped math preserves Markdown emphasis and parentheses', () => {
  const html = renderToStaticMarkup(<MessageMarkdown text="$5 and (**$x^2$**)" />);
  assert.match(html, /<p>\$5 and \(<strong><span class="katex">/);
  assert.match(html, /<annotation encoding="application\/x-tex">x\^2<\/annotation>/);
  assert.match(html, /<\/strong>\)<\/p>/);
});

test('chat preserves prose line breaks, list numbering and GFM formatting without changing code', () => {
  const text = [
    '###### Details',
    '',
    '~~_old_~~',
    'next  ',
    'last',
    '',
    '3. start',
    '   - nested',
    '4. [x] done',
    '5. finish',
    '',
    '> quoted',
    '> line',
    '',
    '---',
    '',
    '| A | B |',
    '|:--|--:|',
    '| 1 | 2 |',
    '',
    '```',
    'one',
    '**two**',
    '```',
  ].join('\n');
  const html = renderToStaticMarkup(<MessageMarkdown text={text} assistantMessage />);
  assert.match(html, /<h6>Details<\/h6>/);
  assert.match(html, /<del><em>old<\/em><\/del><br\/>\s*next<br\/>\s*last/);
  assert.match(html, /<ol start="3" class="contains-task-list">\s*<li>start\s*<ul>/);
  assert.match(html, /<li>finish<\/li>/);
  assert.match(html, /<blockquote>\s*<p>quoted<br\/>\s*line<\/p>\s*<\/blockquote>\s*<hr\/>/);
  assert.match(html, /<td style="text-align:right">2<\/td>/);
  assert.match(html, /<pre><code>one\n\*\*two\*\*/);
  assert.doesNotMatch(renderToStaticMarkup(<MessageMarkdown text={'ordinary\ndocument'} />), /<br/);
});

test('assistant preview links support local Markdown targets and reject unsafe destinations', () => {
  const html = renderToStaticMarkup(
    <MessageMarkdown
      assistantMessage
      messageId="reply"
      onPreview={() => assert.fail()}
      text={[
        '[Absolute](/work/report.md#title)',
        '[Windows](C:\\docs\\weekly%20report.md#title)',
        '[Encoded](D:%5Cdocs%5Ca.md)',
        '[UNC](%5C%5Cserver%5Cshare.md)',
        '[Relative drive](C:report.md)',
        '[Relative](docs/weekly%20report.md)',
        '[URL](file:///work/detail.csv)',
        '[Web](https://example.com/)',
        '[Network](file://server/remote.md)',
        '[Credential](https://someone:secret@example.com/)',
        '[Unsafe](javascript:alert%281%29)',
        '`[Code](docs/code.md)`',
      ].join(' ')}
    />,
  );
  assert.equal(html.match(/class="markdown-file-link"/g)?.length, 5);
  assert.match(html, /data-file-path="C:\/docs\/weekly report.md"/);
  assert.match(html, /data-file-path="D:\/docs\/a.md"/);
  assert.match(html, /data-file-path="\/work\/report.md"/);
  assert.match(html, /docs\/weekly report.md/);
  assert.match(html, /data-file-path="\/work\/detail.csv"/);
  assert.match(html, /href="https:\/\/example.com\/"/);
  assert.doesNotMatch(html, /secret|javascript:|file:|remote.md/);
});

test('only closed Mermaid fences opt into diagram rendering', () => {
  const html = (text: string) => renderToStaticMarkup(<MessageMarkdown text={text} />);
  const source = '~~~~mermaid\nflowchart LR\n A --> B\n';
  assert.doesNotMatch(html(source), /mermaid-diagram/);
  assert.doesNotMatch(html(source + '~~~'), /mermaid-diagram/);
  assert.doesNotMatch(html(source + '    ~~~~'), /mermaid-diagram/);
  assert.doesNotMatch(html(source.trimEnd()), /mermaid-diagram/);
  assert.match(html('> ~~~mermaid\r\n> graph LR\r\n> A --> B\r\n> ~~~'), /mermaid-diagram/);
  assert.match(html(source + '~~~~'), /mermaid-diagram/);
  assert.match(html('```Mermaid\nsequenceDiagram\n A->>B: hello\n```'), /mermaid-diagram/);
  assert.doesNotMatch(html(source.replace('mermaid', 'text') + '~~~~'), /mermaid-diagram/);
});
