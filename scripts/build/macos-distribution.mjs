import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { distributionRoot } from '../dev/distribution.mjs';
import { desktopAnalytics } from './desktop-analytics.mjs';

const manifest = JSON.parse(await readFile(join(distributionRoot, 'package.json'), 'utf8'));
const analytics = desktopAnalytics(manifest);
export const analyticsInfoPlist = analytics?.endpoint
  ? `<key>HHDesktopAnalyticsEndpoint</key><string>${analytics.endpoint}</string>`
  : '';
export const nativeBuild = manifest.hhMacOSBuild
  ? await import(pathToFileURL(join(distributionRoot, manifest.hhMacOSBuild)).href)
  : undefined;
export const editionSource =
  nativeBuild?.editionSource ??
  join(import.meta.dirname, '../../apps/desktop/native/DesktopEdition.swift');

const composition = JSON.parse(
  await readFile(join(distributionRoot, 'plugin-packages.json'), 'utf8'),
);
export const nativeChannels = [];
for (const entry of composition.packages.filter((item) => item.manifest)) {
  const directory = join(distributionRoot, 'node_modules', entry.module);
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  const native = pkg.hhPlugin?.macOS;
  if (!native) continue;
  const id = native.pluginId;
  if (
    !/^[a-z][a-z0-9-]*$/.test(id) ||
    !/^native\/[A-Za-z][A-Za-z0-9]+\.swift$/.test(native.source) ||
    !/^[A-Za-z][A-Za-z0-9]+$/.test(native.factory)
  )
    throw Error('Invalid native channel contribution');
  nativeChannels.push({ id, source: join(directory, native.source), factory: native.factory });
}

export function macOSAppIdentity(distributionPackage, sit) {
  if (distributionPackage === '@hi-harness/distribution-public') {
    return {
      appName: sit ? 'hi harness-sit' : 'hi harness',
      bundleIdentifier: sit ? 'dev.hh.desktop.public.sit' : 'dev.hh.desktop.public',
      dataDirectoryName: sit ? 'hiharness-sit' : 'hiharness',
      artifactPrefix: 'hi-harness',
    };
  }
  return {
    appName: sit ? 'hi harness sit' : 'hi harness',
    bundleIdentifier: sit ? 'dev.hh.desktop.sit' : 'dev.hh.desktop',
    dataDirectoryName: sit ? 'HH SIT' : 'HH',
    artifactPrefix: 'HH',
  };
}
