import assert from 'node:assert/strict';
import test from 'node:test';
import {
  linkedArtifact,
  parseMarkdownBlocks,
  parseMarkdownDocument,
  tokenizeInline,
  tableColumns,
  sameBlock,
} from '../dist/ui/markdown.js';

test('tables interrupt prose, keep escaped and inline pipes, and align missing cells', () => {
  const [text, table] = parseMarkdownBlocks(
    'Results\r\n| Item | Reply |\n|:---|---:|\n|A\\|B|`a|b`|\n|short|',
  );
  const [escaped] = parseMarkdownBlocks('| Args | Value |\n|---|---|\n|\x60a\\|b\x60|ok|');
  assert.deepEqual(tokenizeInline(escaped.rows[0][0]), [{ kind: 'code', value: 'a|b' }]);
  assert.equal(escaped.rows[0][1], 'ok');
  assert.equal(text.text, 'Results');
  assert.deepEqual(table.align, ['left', 'right']);
  assert.deepEqual(table.headers, ['Item', 'Reply']);
  assert.deepEqual(table.rows, [
    ['A|B', '`a|b`'],
    ['short', ''],
  ]);
  assert.deepEqual(tableColumns(table.headers, table.rows, 350), [174, 174]);
  assert.deepEqual(
    tableColumns(['a', 'b', 'c', 'd'], [['![x](img)', 'b', 'c', 'd']], 350),
    [168, 104, 104, 104],
  );
  assert.equal(parseMarkdownBlocks('a | b\n:|:')[0].type, 'paragraph');
});

test('streamed code remains literal and complete Markdown blocks can be reused', () => {
  const text = 'Title\n\n```md\n  ![file](./image.png)\n|a|b|\n|---|---|';
  const before = parseMarkdownBlocks(text);
  const after = parseMarkdownBlocks(text + '\n```\nNext');
  assert.ok(sameBlock(before[0], after[0]));
  assert.ok(sameBlock(before[1], after[1]));
  assert.equal(after[1].code, '  ![file](./image.png)\n|a|b|\n|---|---|');
  assert.equal(sameBlock(after[2], before[0]), false);
});

test('bold text preserves inline code and the text on both sides', () => {
  assert.deepEqual(tokenizeInline('更新：**改用 `orca agent send/wait/read`，操作完成。**'), [
    { kind: 'text', value: '更新：' },
    {
      kind: 'bold',
      children: [
        { kind: 'text', value: '改用 ' },
        { kind: 'code', value: 'orca agent send/wait/read' },
        { kind: 'text', value: '，操作完成。' },
      ],
    },
  ]);
});

test('a link inside bold text keeps its destination and leaves adjacent code outside', () => {
  const url = 'https://github.com/hi-harness/hi-harness/pull/586';
  assert.deepEqual(
    tokenizeInline('**PR 已提交：[查看 #586](' + url + ')**。目标 `release-1.3.0`'),
    [
      {
        kind: 'bold',
        children: [
          { kind: 'text', value: 'PR 已提交：' },
          { kind: 'link', label: [{ kind: 'text', value: '查看 #586' }], url },
        ],
      },
      { kind: 'text', value: '。目标 ' },
      { kind: 'code', value: 'release-1.3.0' },
    ],
  );
});

test('host file references preserve names, Unicode, spaces and source lines without opening arbitrary URLs', () => {
  const parse = (text) => tokenizeInline(text)[0];
  assert.deepEqual(parse('[Note](/Users/demo/A%20B/报告(2).md#L42)'), {
    kind: 'file',
    label: [{ kind: 'text', value: 'Note' }],
    path: '/Users/demo/A B/报告(2).md#L42',
    filename: '报告(2).md:42',
  });
  assert.equal(parse('[Note](reports/week.pdf)').kind, 'file');
  assert.equal(parse('[Note](file:///Users/demo/report.pdf)').path, '/Users/demo/report.pdf');
  assert.equal(parse('[Note](C:/docs/readme.md)').kind, 'file');
  for (const url of ['file:///C:/docs/readme.md', 'file://localhost/C:/docs/readme.md']) {
    const file = parse('[Note](' + url + ')');
    const artifact = { path: 'C:\\docs\\readme.md' };
    assert.equal(linkedArtifact(file.path, [artifact]), artifact);
  }
  assert.equal(parse('`[Note](/private/file)`').kind, 'code');
  assert.equal(
    parse('[Help](https://example.test/guide_(iOS))').url,
    'https://example.test/guide_(iOS)',
  );
  for (const path of [
    '//evil/path',
    '/%2Fserver/doc',
    'javascript:alert(1)',
    'file://remote/private/file',
    'file:////remote/file',
    '/Users/%00test',
    '/v1/chat/private',
    '/abc%F0',
    'https://user:password@host/path',
  ])
    assert.deepEqual(parse('[text](' + path + ')'), { kind: 'text', value: 'text' });
});

test('file preview requires an exact, unambiguous conversation artifact path', () => {
  const pdf = { id: 'pdf', path: './reports/week.pdf' };
  assert.equal(linkedArtifact(pdf.path, [pdf, { path: './other/week.pdf' }]), pdf);
  assert.equal(linkedArtifact(pdf.path, [pdf, { ...pdf, id: 'other' }]), undefined);
  assert.equal(linkedArtifact('week.pdf', [pdf]), undefined);
  assert.equal(linkedArtifact('../reports/week.pdf', [pdf]), undefined);
});

test('native chat renders heading levels, nested quotes, list numbers and task states', () => {
  const [heading, subtitle, quote, rule, list] = parseMarkdownBlocks(
    'Title\n===\n\n###### Details\n\n> first\n> > second\n\n---\n\n3. Start\n   - [x] done\n   - [ ] todo\n4. Finish',
  );
  assert.deepEqual(heading, { type: 'heading', level: 1, text: 'Title' });
  assert.deepEqual(subtitle, { type: 'heading', level: 6, text: 'Details' });
  assert.equal(quote.blocks[1].type, 'blockquote');
  assert.equal(quote.blocks[1].blocks[0].text, 'second');
  assert.equal(rule.type, 'hr');
  assert.deepEqual(
    list.items.map((item) => item.marker),
    ['3.', '4.'],
  );
  const nested = list.items[0].blocks[1];
  assert.deepEqual(
    nested.items.map((item) => item.marker),
    ['☑', '☐'],
  );
  assert.equal(nested.items[0].blocks[0].text, 'done');
  assert.ok(!sameBlock(nested, parseMarkdownBlocks('- [ ] done\n- [ ] todo')[0]));
});

test('native chat keeps nested formatting, line breaks, URLs and literal code distinct', () => {
  const tokens = tokenizeInline(
    '看**“中文”**。~~_old_~~\nhttps://example.org\n`~~code~~`<br/>foo_bar_baz',
  );
  assert.deepEqual(tokens[1], { kind: 'bold', children: [{ kind: 'text', value: '“中文”' }] });
  assert.equal(tokens[3].kind, 'strike');
  assert.equal(tokens[3].children[0].kind, 'italic');
  assert.equal(tokens[4].value, '\n');
  assert.equal(tokens[5].url, 'https://example.org');
  for (const href of ['https://example.org', 'docs/readme.md']) {
    const [link] = tokenizeInline('[**Guide** and \x60code\x60](' + href + ')');
    assert.deepEqual(link.label, [
      { kind: 'bold', children: [{ kind: 'text', value: 'Guide' }] },
      { kind: 'text', value: ' and ' },
      { kind: 'code', value: 'code' },
    ]);
  }
  assert.deepEqual(tokens[7], { kind: 'code', value: '~~code~~' });
  assert.equal(tokens[8].value, '\n');
  assert.equal(tokens[9].value, 'foo_bar_baz');
  assert.equal(
    tokenizeInline('\\*raw\\*')
      .map((t) => t.value)
      .join(''),
    '*raw*',
  );
});

test('ordered tasks keep both numbering and task state in mixed lists', () => {
  const [list] = parseMarkdownBlocks('3. [x] ready\n4. ordinary\n5. [ ] next\n   - [ ] child');
  assert.deepEqual(
    list.items.map((item) => item.marker),
    ['3. ☑', '4.', '5. ☐'],
  );
  assert.equal(list.items[2].blocks[1].items[0].marker, '☐');
  assert.deepEqual(tokenizeInline('`one  two`'), [{ kind: 'code', value: 'one  two' }]);
});

test('loose task paragraphs use one marker and keep literal brackets and nested blocks', () => {
  const [list] = parseMarkdownBlocks('- [x] [x] literal\n\n  More details\n\n- [ ] **Next**');
  assert.deepEqual(
    list.items.map((item) => [item.marker, ...item.blocks.map((block) => block.text)]),
    [
      ['☑', '[x] literal', 'More details'],
      ['☐', '**Next**'],
    ],
  );
});

test('reference definitions resolve throughout a single reply and stay out of the rendered blocks', () => {
  const source =
    '[Site][docs]\n\n> [Report][]\n\n[DOCS]: https://example.org/a\n[report]: <folder/report 1.pdf>';
  const { blocks, links } = parseMarkdownDocument(source);
  assert.equal(blocks.length, 2);
  assert.deepEqual(tokenizeInline(blocks[0].text, links), [
    { kind: 'link', label: [{ kind: 'text', value: 'Site' }], url: 'https://example.org/a' },
  ]);
  assert.equal(tokenizeInline(blocks[1].blocks[0].text, links)[0].path, 'folder/report 1.pdf');
  assert.equal(tokenizeInline(blocks[0].text)[0].kind, 'text');
  assert.equal(
    tokenizeInline('[unsafe]', parseMarkdownDocument('[unsafe]: javascript:bad').links)[0].kind,
    'text',
  );
});
