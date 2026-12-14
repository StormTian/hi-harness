import { mkdir, mkdtemp, writeFile, access, cp, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve, join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { root } from '../dev/workspaces.mjs';
import { distribution } from '../dev/distribution.mjs';
import {
  analyticsInfoPlist,
  macOSAppIdentity,
  nativeBuild,
  editionSource,
  nativeChannels,
} from './macos-distribution.mjs';

const [destination, identity, mode, devMode, webDirectory] = process.argv.slice(2);
const web = resolve(webDirectory ?? join(root, 'apps/desktop/dist/web'));
const development = mode === '--development';
const collectorIdentifier =
  (development ? 'dev.hh.runtime-development' : 'dev.hh.collector') +
  (distribution.package === '@hi-harness/distribution-public' ? '.public' : '');
const devServer = devMode === '--dev-server';
const standalone = devMode === '--client';
const edition = macOSAppIdentity(distribution.package, false);
if (
  process.platform !== 'darwin' ||
  !destination ||
  !identity ||
  (identity === '-' && !development) ||
  (devMode !== undefined && devMode !== '--combined' && !standalone && (!development || !devServer))
)
  throw new Error(
    'Usage: node scripts/build/macos-collector.mjs <stable .app path> <Apple signing identity | - --development [--dev-server]>',
  );
const app = resolve(destination);
if (!app.endsWith('.app')) throw new Error('Destination must be an application bundle');
const contents = join(app, 'Contents');
if (!devServer) await access(join(web, 'index.html'));
await mkdir(join(contents, 'Resources/companion'), { recursive: true });
const run = (command, args) => {
  const result = spawnSync(command, args, { stdio: 'pipe' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
};
// All native bundles use the same icon, including Dock/Finder and system notifications.
const iconDirectory = await mkdtemp(join(tmpdir(), 'hh-icons-'));
try {
  const iconset = join(iconDirectory, 'HH.iconset');
  await mkdir(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2])
      run('/usr/bin/sips', [
        '-z',
        String(size * scale),
        String(size * scale),
        join(root, 'apps/desktop/public/hh-app-icon.png'),
        '--out',
        join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`),
      ]);
  }
  run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', join(contents, 'Resources/HH.icns')]);
  run('/usr/bin/sips', [
    '-z',
    '88',
    '88',
    join(root, 'apps/desktop/public/hh-app-icon.png'),
    '--out',
    join(contents, 'Resources/HHStatusIcon.png'),
  ]);
} finally {
  await rm(iconDirectory, { recursive: true, force: true });
}
await cp(
  join(root, 'apps/desktop/public/hh-companion-still.png'),
  join(contents, 'Resources/companion/hh-companion-still.png'),
);
const publicPet = join(root, 'apps/desktop/public/hh-default-pet');
await cp(publicPet, join(contents, 'Resources/companion/default-pet'), { recursive: true });
await rm(join(contents, 'Resources/web'), { recursive: true, force: true });
if (!devServer)
  await cp(web, join(contents, 'Resources/web'), {
    recursive: true,
  });
await mkdir(join(contents, 'MacOS'), { recursive: true });
await writeFile(
  join(contents, 'Info.plist'),
  `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${standalone ? edition.bundleIdentifier + '.client' : collectorIdentifier}</string><key>CFBundleName</key><string>${standalone ? 'hi harness Desktop' : 'hi harness Collector'}</string>
<key>HHDataDirectoryName</key><string>${edition.dataDirectoryName} Desktop</string>
<key>CFBundleExecutable</key><string>HHCollector</string><key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string><key>LSUIElement</key><true/>
<key>CFBundleIconFile</key><string>HH</string>
${nativeBuild?.infoPlist(true) ?? ''}
${devServer ? '' : analyticsInfoPlist}
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>NSMicrophoneUsageDescription</key><string>Record speech for dictation and live transcription when you start voice input.</string>
<key>NSHighResolutionCapable</key><true/><key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>`,
);
const sources = [
  'apps/desktop/native/NotificationSource.swift',
  'apps/desktop/native/NotificationSubscriptions.swift',
  'apps/desktop/native/CollectorQueue.swift',
  'apps/desktop/native/CollectorApp.swift',
  'apps/desktop/native/DesktopCollector.swift',
  'apps/desktop/native/DesktopWindow.swift',
  'apps/desktop/native/DesktopLanguage.swift',
  'apps/desktop/native/DesktopAttachments.swift',
  'apps/desktop/native/CompanionState.swift',
  'apps/desktop/native/DesktopCompanion.swift',
  'apps/desktop/native/CompanionView.swift',
  'apps/desktop/native/CompanionSprite.swift',
  'apps/desktop/native/PetDefinition.swift',
  'apps/desktop/native/DesktopPets.swift',
  'apps/desktop/native/PetAppLink.swift',
  'apps/desktop/native/DesktopIdentity.swift',
  'apps/desktop/native/DesktopAccounts.swift',
  'apps/desktop/native/DesktopSync.swift',
  'apps/desktop/native/DesktopLocation.swift',
  'apps/desktop/native/DesktopCommand.swift',
  'apps/desktop/native/BundledRuntime.swift',
  'apps/desktop/native/RuntimeLog.swift',
  'apps/desktop/native/DesktopStorage.swift',
  'apps/desktop/native/InstalledSetup.swift',
  'apps/desktop/native/DesktopUpdates.swift',
  'apps/desktop/native/EgoLiteInstaller.swift',
]
  .filter(
    (file) =>
      !standalone ||
      !['BundledRuntime.swift', 'InstalledSetup.swift'].some((name) => file.endsWith('/' + name)),
  )
  .map((file) => join(root, file));
const nativeRegistry = join(
  await mkdtemp(join(tmpdir(), 'hh-channel-build-')),
  'InstalledChannelActions.swift',
);
try {
  await writeFile(
    nativeRegistry,
    `import Foundation
typealias DesktopChannelAction = @MainActor (DesktopWindow, String, [String:Any]) async throws -> Any
@MainActor func installedChannelActions(_ config: CollectorConfig) -> [String:DesktopChannelAction] {
    [${nativeChannels.map((item) => JSON.stringify(item.id) + ': ' + item.factory + '(config)').join(', ') || ':'}]
}
`,
  );
  sources.push(editionSource, nativeRegistry, ...nativeChannels.map((item) => item.source));
  for (const file of sources) await access(file);
  const executable = join(contents, 'MacOS/HHCollector');
  const architectures =
    process.env.HH_MACOS_ARCH === 'universal'
      ? ['arm64', 'x86_64']
      : [process.arch === 'arm64' ? 'arm64' : 'x86_64'];
  const slices = [];
  for (const arch of architectures) {
    const output = architectures.length === 1 ? executable : join(dirname(nativeRegistry), arch);
    run('xcrun', [
      'swiftc',
      '-target',
      arch + '-apple-macos14.0',
      ...(standalone ? ['-D', 'HH_STANDALONE_CLIENT'] : []),
      ...(devServer ? ['-D', 'HH_DESKTOP_DEV', '-g', '-Onone'] : []),
      ...sources,
      '-o',
      output,
      '-lsqlite3',
    ]);
    slices.push(output);
  }
  if (slices.length > 1) run('/usr/bin/lipo', ['-create', ...slices, '-output', executable]);
  const audioEntitlements = join(dirname(nativeRegistry), 'desktop-entitlements.plist');
  await writeFile(
    audioEntitlements,
    '<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.device.audio-input</key><true/></dict></plist>',
  );
  run('codesign', [
    '--force',
    '--options',
    'runtime',
    '--entitlements',
    audioEntitlements,
    '--sign',
    identity,
    app,
  ]);
  run('codesign', ['--verify', '--strict', app]);
} finally {
  await rm(dirname(nativeRegistry), { recursive: true, force: true });
}
console.info(`Signed desktop application: ${app}`);
