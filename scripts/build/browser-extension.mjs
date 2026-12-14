import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function distributionIncludesChromeExtension(distributionRoot) {
  const pluginPackages = JSON.parse(
    await readFile(join(distributionRoot, 'plugin-packages.json'), 'utf8'),
  );
  return (
    Array.isArray(pluginPackages.packages) &&
    pluginPackages.packages.some((entry) => entry.module === '@hi-harness/plugin-hi-harness-chrome')
  );
}

/** Build the unpacked Chrome extension directly into `<resources>/browser-extension` when selected. */
export async function buildBundledChromeExtension({
  root,
  distributionRoot,
  outputDirectory,
  runStep,
  skipIfPresent = false,
}) {
  if (!(await distributionIncludesChromeExtension(distributionRoot))) return true;
  if (skipIfPresent && existsSync(join(outputDirectory, 'manifest.json'))) return true;
  const tsc = join(root, 'node_modules/typescript/bin/tsc');
  if (!(await runStep(process.execPath, [tsc, '--build', 'packages/design-tokens']))) return false;
  return await runStep(process.execPath, [
    join(root, 'apps/browser-extension/build.mjs'),
    outputDirectory,
  ]);
}
