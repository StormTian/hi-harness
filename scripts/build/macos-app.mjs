import { spawnSync } from 'node:child_process';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  realpath,
  lstat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { desktopConfigRoot, distribution, distributionRoot } from '../dev/distribution.mjs';
import { releasePolicy } from './release-policy.mjs';
import { auditBundleCredentials } from './audit-bundle-credentials.mjs';
import { root } from '../dev/workspaces.mjs';
import { dedupePackagedResources } from './dedupe-packaged-resources.mjs';
import { installLocalHost } from './local-host.mjs';
import { auditDistribution } from './audit-distribution.mjs';
import { compactRuntime } from './compact-runtime.mjs';
import { trimPackagedDependencies } from './trim-packaged-dependencies.mjs';
import { installUniversalNode } from './macos-universal-node.mjs';
import { signMacOSCode } from './macos-sign.mjs';
import { analyticsInfoPlist, macOSAppIdentity, nativeBuild } from './macos-distribution.mjs';

// A production dependency deployment, never a copy of the checkout or a user's data directory.
const args = process.argv.slice(2);
const universal = process.env.HH_MACOS_ARCH === 'universal';
if (universal && distribution.package !== '@hi-harness/distribution-public')
  throw new Error('Universal packaging requires the public distribution');
const architecture = universal ? 'universal' : 'arm64';
const output = resolve(args[0] ?? join(root, '.runtime/macos-dist'));
const identity = args[1] ?? process.env.IDENTITY ?? '-';
const signingKeychain =
  identity !== '-' && process.env.SIGN_KEYCHAIN ? ['--keychain', process.env.SIGN_KEYCHAIN] : [];
if (identity !== '-' && !/^Developer ID Application: .+ \([A-Z0-9]{10}\)$/.test(identity))
  throw new Error('Use the full Developer ID Application identity, including its Team ID');
const sourceConfig = resolve(args[2] ?? join(desktopConfigRoot, 'desktop-bundle.json'));
const releaseFile = resolve(args[3] ?? join(desktopConfigRoot, 'desktop-release.json'));
const releaseConfig = JSON.parse(await readFile(releaseFile, 'utf8'));
const { version, build, testVersion, previewVersion } = releaseConfig;
if (
  previewVersion !== undefined &&
  (testVersion !== undefined ||
    typeof previewVersion !== 'string' ||
    !/^\d+\.\d+\.\d+-prod\.\d{8}\.[1-9]\d*$/.test(previewVersion) ||
    !previewVersion.startsWith(version + '-prod.'))
)
  throw new Error('Invalid production preview version');
if (
  testVersion !== undefined &&
  (typeof testVersion !== 'string' ||
    !/^\d+\.\d+\.\d+-sit\.\d{8}\.[1-9]\d*$/.test(testVersion) ||
    !testVersion.startsWith(version + '-sit.'))
)
  throw new Error('Invalid SIT test version');
const manualUpdates = releaseConfig.manualUpdates === true;
if (manualUpdates && (releaseConfig.manifestURL !== undefined || testVersion || previewVersion))
  throw new Error('Manual updates require a standalone installer without an update manifest');
if (distribution.package === '@hi-harness/distribution-public' && releaseConfig.manifestURL) {
  const { origin, protocol } = new URL(releaseConfig.manifestURL);
  if (protocol !== 'https:' || !distribution.updateOrigins?.includes(origin))
    throw new Error('Public update service must be in the distribution updateOrigins list');
  (await releasePolicy())?.auditUpdate(releaseConfig.manifestURL);
}
if (
  !manualUpdates &&
  !testVersion &&
  !previewVersion &&
  (!releaseConfig.manifestURL || new URL(releaseConfig.manifestURL).protocol !== 'https:')
)
  throw new Error('Configure the HTTPS manifestURL before packaging hi harness');
const { appName, bundleIdentifier, dataDirectoryName, artifactPrefix } = macOSAppIdentity(
  distribution.package,
  Boolean(testVersion),
);
const displayVersion = testVersion ?? previewVersion ?? version;
const parsedVersion =
  typeof version === 'string' &&
  /^((?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8}))(?:-dev(?:[0-9]{0,9}|-[a-f0-9]{7,40}))?$/.exec(
    version,
  );
if (!parsedVersion || parsedVersion[0] !== version || !Number.isSafeInteger(build) || build < 1)
  throw new Error('Invalid desktop release version/build');
const shortVersion = parsedVersion[1];
if (
  args.length > 4 ||
  process.platform !== 'darwin' ||
  (process.arch !== 'arm64' && !(universal && process.arch === 'x64'))
)
  throw new Error(
    'Usage (Apple Silicon): pnpm package:mac [output-directory] [Developer ID identity] [hh.json] [release-config.json]',
  );
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status})`);
  return result.stdout;
};
const swiftVersion = run('swift', ['--version'], { encoding: 'utf8', stdio: 'pipe' });
const swift = /Swift version (\d+)\.(\d+)/i.exec(swiftVersion);
if (!swift || Number(swift[1]) < 6 || (Number(swift[1]) === 6 && Number(swift[2]) < 2))
  throw new Error('DMG layout requires Swift 6.2 or newer on PATH');
if (identity !== '-') {
  const identities = run(
    '/usr/bin/security',
    [
      'find-identity',
      '-v',
      '-p',
      'codesigning',
      ...(process.env.SIGN_KEYCHAIN ? [process.env.SIGN_KEYCHAIN] : []),
    ],
    { encoding: 'utf8', stdio: 'pipe' },
  );
  if (!identities.includes(`"${identity}"`))
    throw new Error(
      'Requested Developer ID Application identity is unavailable in the selected Keychain; no other identity will be used',
    );
}
const node = await realpath(process.execPath);
const [nodeMajor, nodeMinor, nodePatch] = process.versions.node.split('.').map(Number);
if (nodeMajor !== 22 || nodeMinor < 22 || (nodeMinor === 22 && nodePatch < 3))
  throw new Error('Package with the standalone Node 22.22.3+ (22.x) binary for Sandbox Lite');
const linked = run('/usr/bin/otool', ['-L', node], { encoding: 'utf8', stdio: 'pipe' });
if (
  linked
    .split('\n')
    .slice(1)
    .some((line) => line.trim() && !/^\s*\/(usr\/lib|System\/Library)\//.test(line))
)
  throw new Error('Node has non-system dylibs; use an official standalone Node distribution');
await mkdir(output, { recursive: true });
// pnpm's legacy deploy resolves executable links relative to the workspace.
// Keep its staging directory inside the checkout, even for an external DMG output path.
const buildRoot = join(root, '.runtime/macos-build');
await mkdir(buildRoot, { recursive: true });
const stage = await mkdtemp(join(buildRoot, 'build-'));
const app = join(stage, appName + '.app');
const contents = join(app, 'Contents');
const resources = join(contents, 'Resources');
run(process.execPath, ['scripts/build/desktop.mjs', app, '-', '--with-local-host'], {
  env: { ...process.env, HH_PACKAGED_DESKTOP_VERSION: displayVersion },
});
const assembledRuntime = join(stage, 'runtime');
run(process.execPath, ['scripts/build/runtime.mjs', assembledRuntime, releaseFile]);
for (const name of await readdir(assembledRuntime))
  await rename(join(assembledRuntime, name), join(resources, name));
const runtimeProduct = join(resources, 'app');
run('pnpm', ['exec', 'tsc', '-b', 'distributions/local-host']);
const additionalPackages = await installLocalHost(runtimeProduct);
console.info(
  'Excluded dependency development files:',
  await trimPackagedDependencies(join(runtimeProduct, 'node_modules')),
);
await auditDistribution(runtimeProduct, { additionalPackages, excludeOfflineEmbedding: true });
run(node, [join(runtimeProduct, 'dist/desktop.js'), 'bundle', sourceConfig, resources]);
const toolInfo = JSON.parse(await readFile(join(resources, 'build-info.json'), 'utf8'));

await writeFile(
  join(contents, 'Info.plist'),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleIdentifier}</string>
<key>HHDataDirectoryName</key><string>${dataDirectoryName}</string>
<key>CFBundleName</key><string>${appName}</string><key>CFBundleDisplayName</key><string>${appName}</string>
${distribution.package === '@hi-harness/distribution-public' ? '' : `<key>CFBundleAlternateNames</key><array><string>${testVersion ? 'hh sit' : 'hh'}</string></array>`}
<key>CFBundleExecutable</key><string>HHCollector</string><key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${build}</string><key>CFBundleShortVersionString</key><string>${shortVersion}</string>
<key>CFBundleGetInfoString</key><string>${displayVersion}</string>
${nativeBuild?.infoPlist(Boolean(testVersion)) ?? ''}
${analyticsInfoPlist}
<key>HHSupportsInAppUpdates</key>${identity === '-' || manualUpdates ? '<false/>' : '<true/>'}
<key>CFBundleIconFile</key><string>HH</string><key>LSMinimumSystemVersion</key><string>14.0</string>
<key>NSMicrophoneUsageDescription</key><string>Record speech for dictation and live transcription when you start voice input.</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>\n`,
);
const buildInfo = JSON.parse(await readFile(join(resources, 'web/build-info.json'), 'utf8'));
await writeFile(
  join(resources, 'build-info.json'),
  JSON.stringify(
    {
      ...buildInfo,
      ...toolInfo,
      version: displayVersion,
      bundleIdentifier,
      architecture,
      node: process.version,
    },
    null,
    2,
  ) + '\n',
);

const macho = [];
async function inspect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await realpath(file);
      if (!target.startsWith(app + sep))
        throw new Error(`Bundle symlink escapes application: ${relative(app, file)}`);
      continue;
    }
    if (entry.isDirectory()) {
      await inspect(file);
      continue;
    }
    if (/^(hh\.json|\.env(?:\..*)?|auth\.json|.*\.(?:sqlite|db)(?:-.*)?)$/.test(entry.name))
      throw new Error(`Unexpected runtime data in bundle: ${relative(app, file)}`);
    const stat = await lstat(file);
    if (stat.size < 4) continue;
    // file(1) only inspects package binaries; no execution of third-party install scripts.
    if (['.node', '.dylib'].some((suffix) => entry.name.endsWith(suffix)) || stat.mode & 0o111) {
      const kind = run('/usr/bin/file', ['-b', file], { encoding: 'utf8', stdio: 'pipe' });
      if (kind.includes('Mach-O')) macho.push(file);
    }
  }
}
console.info('Packaged resource deduplication:', await dedupePackagedResources(resources));
if (distribution.package === '@hi-harness/distribution-public')
  await compactRuntime(resources, stage);
if (universal) await installUniversalNode(stage, join(resources, 'bin/node'));
await auditBundleCredentials(app);
await inspect(app);
const entitlements = join(stage, 'node-entitlements.plist');
await writeFile(
  entitlements,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/><key>com.apple.security.cs.disable-library-validation</key><true/></dict></plist>`,
);
const codexEntitlements = join(stage, 'codex-entitlements.plist');
await writeFile(
  codexEntitlements,
  `<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/></dict></plist>`,
);
if (universal)
  for (const file of macho) {
    const slices = run('/usr/bin/lipo', ['-archs', file], { encoding: 'utf8', stdio: 'pipe' })
      .trim()
      .split(/\s+/);
    if (!['arm64', 'x86_64'].every((arch) => slices.includes(arch)))
      throw new Error(
        `Missing Universal architecture in ${relative(app, file)}: ${slices.join(', ')}`,
      );
  }
for (const file of macho)
  await signMacOSCode(file, [
    '--force',
    '--options',
    'runtime',
    ...(identity === '-' ? [] : ['--timestamp']),
    ...signingKeychain,
    '--sign',
    identity,
    ...(file === join(resources, 'bin/node')
      ? ['--entitlements', entitlements]
      : file === join(resources, 'codex-cli/bin/codex-code-mode-host')
        ? ['--entitlements', codexEntitlements]
        : []),
  ]);
const desktopEntitlements = join(stage, 'desktop-entitlements.plist');
await writeFile(
  desktopEntitlements,
  '<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.device.audio-input</key><true/></dict></plist>',
);
await signMacOSCode(app, [
  '--entitlements',
  desktopEntitlements,
  '--force',
  '--options',
  'runtime',
  ...(identity === '-' ? [] : ['--timestamp']),
  ...signingKeychain,
  '--sign',
  identity,
]);
run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
run(join(resources, 'bin/node'), [
  '-e',
  'require("node:sqlite"); console.log("Bundled Node verified")',
]);

const volume = join(stage, 'volume');
await mkdir(volume);
run('/usr/bin/ditto', [app, join(volume, appName + '.app')]);
await symlink('/Applications', join(volume, 'Applications'));
await cp(join(root, distribution.macInstallGuide), join(volume, '安装说明.md'));
const filename = `${artifactPrefix}-${displayVersion}-${architecture}.dmg`;
const dmg = join(output, filename);
// Copy only after the container signature has been verified.
const stagedDmg = join(stage, filename);
run(process.execPath, [join(root, 'scripts/build/macos-dmg.mjs'), volume, appName, stagedDmg]);
if (identity !== '-') {
  await signMacOSCode(stagedDmg, ['--sign', identity, '--timestamp', ...signingKeychain]);
  run('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', stagedDmg]);
}
await cp(stagedDmg, dmg);
const digest = createHash('sha256')
  .update(await readFile(dmg))
  .digest('hex');
await writeFile(dmg + '.sha256', digest + '  ' + filename + '\n');
console.info(
  `Application: ${app}\nInstaller: ${dmg}\nSHA256: ${digest}\nSigning: ${identity === '-' ? 'ad-hoc, not notarized (internal test only)' : 'Developer ID signed; not notarized. Use pnpm notarize:mac before distribution'}`,
);
