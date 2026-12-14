import { copyFile, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';
import { dts } from 'rollup-plugin-dts';

const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const output = file('../dist/npm/');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const [entry, source] of [
  ['index', 'author'],
  ['browser', 'browser'],
]) {
  for (const suffix of ['js', 'd.ts']) {
    const bundle = await rollup({
      input: file('../dist/' + source + '.' + suffix),
      external: ['zod', /^node:/],
      plugins:
        suffix === 'd.ts'
          ? [dts({ respectExternal: true, tsconfig: file('../tsconfig.json') })]
          : [],
      onwarn(warning, report) {
        if (warning.code === 'UNRESOLVED_IMPORT') throw new Error(warning.message);
        report(warning);
      },
    });
    try {
      await bundle.write({ file: output + entry + '.' + suffix, format: 'es' });
    } finally {
      await bundle.close();
    }
  }
}
for (const name of ['package.json', 'README.md']) await copyFile(file(name), output + name);
await copyFile(file('../../../LICENSE'), output + 'LICENSE');
