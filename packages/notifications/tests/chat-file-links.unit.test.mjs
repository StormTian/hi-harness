import assert from 'node:assert/strict';
import test from 'node:test';
import { chatFileLinkAt } from '../dist/index.js';

test('preview lookup normalizes Windows drive links at their original Markdown offsets', () => {
  const prefix = '报告 📎 ';
  for (const link of [
    '[Report](C:\\docs\\weekly%20report.md#title)',
    '[Report](C:%5Cdocs%5cweekly%20report.md)',
    '[Report][id]\n\n[id]: <C:\\docs\\weekly report.md>',
    '[Report](file:///C:/docs/weekly%20report.md)',
  ]) {
    assert.equal(chatFileLinkAt(prefix + link, prefix.length), 'C:/docs/weekly report.md');
    assert.equal(chatFileLinkAt(prefix + link, 0), undefined);
  }
  assert.equal(chatFileLinkAt('[Relative](C:report.md)', 0), undefined);
  assert.equal(chatFileLinkAt('[Web](https://example.org/docs)', 0), undefined);
});
