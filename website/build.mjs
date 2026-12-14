import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { escape, fill } from './template.mjs';
import { buildBlog } from './blog/build.mjs';
import { controls } from './controls/render.mjs';

const source = new URL('./', import.meta.url);
const output = new URL('../dist/site/', source);
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await cp(new URL('assets/', source), new URL('assets/', output), { recursive: true });
await cp(new URL('../dist/docs/', source), new URL('docs/', output), { recursive: true });
const icons = await readFile(new URL('icons.html', source), 'utf8');
const workspace = await readFile(new URL('workspace.html', source), 'utf8');
const navigation = await readFile(new URL('navigation.html', source), 'utf8');
async function layout(file) {
  let html = (await readFile(new URL(file, source), 'utf8'))
    .replace('{{navigation}}', navigation)
    .replace('{{icons}}', icons)
    .replace('{{workspace}}', workspace);
  for (const [, path] of html.matchAll(/(?:src|href)="(\/[^"]+\.(?:css|js))"/g)) {
    const bytes = await readFile(new URL('.' + path, output));
    const version = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    html = html.replaceAll(`"${path}"`, `"${path}?v=${version}"`);
  }
  return html;
}
const html = await layout('index.html'),
  peoplePage = await layout('contributors.html'),
  demoPage = await layout('demo-page.html'),
  blogPage = await layout('blog/layout.html');
const copy = JSON.parse(await readFile(new URL('copy.json', source), 'utf8'));
const demo = JSON.parse(await readFile(new URL('./demo.json', source), 'utf8'));
const reportScript = await readFile(new URL('weekly-reports.json', source), 'utf8');
for (const locale of ['en', 'zh']) {
  const zh = locale === 'zh';
  const dir = zh ? new URL('zh/', output) : output;
  const text = Object.fromEntries(
    Object.entries(copy).map(([key, labels]) => [key, escape(labels[locale])]),
  );
  const story = Object.fromEntries(Object.entries(demo).map(([key, pair]) => [key, pair[locale]]));
  const weeks = JSON.parse(reportScript, (_, value) => value?.[locale] ?? value);
  const values = {
    ...text,
    ...Object.fromEntries(Object.entries(story).map(([key, value]) => [key, escape(value)])),
    demoData: JSON.stringify({ ...story, weeks }).replaceAll('<', '\\u003c'),
    lang: zh ? 'zh-CN' : 'en',
    blogUrl: zh ? '/zh/blog/' : '/blog/',
    blogCurrent: '',
    contributorsUrl: zh ? '/zh/contributors/' : '/contributors/',
    peopleCurrent: '',
    docsUrl: zh ? '/docs/zh/' : '/docs/',
    artDir: zh ? 'zh/' : '',
    homeUrl: zh ? '/zh/' : '/',
    icpNotice:
      process.env.HI_HARNESS_SITE_HOST === 'hi-harness.com'
        ? '<p class="footer-icp"><a href="https://beian.miit.gov.cn/">浙ICP备2026109845号-1</a></p>'
        : '',
    controls: controls({ english: '/', chinese: '/zh/', zh }),
  };
  await mkdir(dir, { recursive: true });
  await writeFile(new URL('index.html', dir), fill(html, values));
  await buildBlog({ dir, locale, template: blogPage, values });
  const peopleDir = new URL('contributors/', dir);
  await mkdir(peopleDir, { recursive: true });
  await writeFile(
    new URL('index.html', peopleDir),
    fill(peoplePage, {
      ...values,
      peopleCurrent: 'aria-current="page"',
      controls: controls({ english: '/contributors/', chinese: '/zh/contributors/', zh }),
    }),
  );
  const demoDir = new URL('demo/', dir);
  await mkdir(demoDir, { recursive: true });
  await writeFile(
    new URL('index.html', demoDir),
    fill(demoPage, {
      ...values,
      controls: controls({ english: '/demo/', chinese: '/zh/demo/', zh }),
    }),
  );
}
