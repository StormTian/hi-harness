import { build } from 'esbuild';
import { mkdir, writeFile, readFile, realpath } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const adapterArgument = process.argv.indexOf('--adapter');
const adapterRoot = await realpath(
  adapterArgument < 0
    ? dirname(dirname(fileURLToPath(import.meta.resolve('@hi-harness/harness-adapter'))))
    : resolve(process.argv[adapterArgument + 1]),
);
const adapterManifest = JSON.parse(await readFile(adapterRoot + '/package.json', 'utf8'));
const selection = JSON.parse(await readFile(adapterRoot + '/dist/harness-selection.json', 'utf8'));
const entriesOnly = process.argv[3] === '--entries-only';
const connectionFile = process.argv[3] ?? process.env.HH_RUNTIME_CONNECTION_FILE;
if (!connectionFile)
  throw new Error(
    'Pass the Runtime connection file as the second argument or HH_RUNTIME_CONNECTION_FILE',
  );
const { definition, registeredTools } = entriesOnly
  ? { definition: { tools: [] } }
  : JSON.parse(await readFile(connectionFile, 'utf8'));
const tools = registeredTools ?? definition?.tools;
if (!Array.isArray(tools)) throw new Error('Runtime connection file has no tool definitions');

const output = resolve(process.argv[2] ?? '/tmp/hh-runtime-plugins');
const root = dirname(dirname(fileURLToPath(import.meta.url)));
for (const kind of ['codex', 'openclaw', 'opencode'].filter((kind) =>
  selection.drivers.includes(kind),
)) {
  const directory = output + '/' + kind;
  await mkdir(directory, { recursive: true });
  const imports = `import{createRuntimeCodexPlugin,createRuntimeOpenClawPlugin,createRuntimeOpenCodePlugin}from'@hi-harness/runtime-service/native-runtime';const file=process.env.HH_RUNTIME_CONNECTION_FILE;if(!file)throw Error('HH_RUNTIME_CONNECTION_FILE required');`;
  const source =
    kind === 'codex'
      ? `${imports}const plugin=await createRuntimeCodexPlugin(file);if(process.argv[2]==='mcp')plugin.serveStdio();else{try{let input='';for await(const b of process.stdin)input+=b;process.stdout.write(JSON.stringify(await plugin.handleHook(JSON.parse(input))))}catch{process.exitCode=2}finally{await plugin.dispose()}}`
      : kind === 'opencode'
        ? `${imports}export const HH = async () => createRuntimeOpenCodePlugin(file);`
        : `${imports}export default createRuntimeOpenClawPlugin(file);`;
  await build({
    stdin: { contents: source, resolveDir: root, sourcefile: 'native-entry.mjs' },
    outfile: directory + '/entry.mjs',
    platform: 'node',
    target: 'node22',
    format: 'esm',
    bundle: true,
    plugins: [
      {
        name: 'selected-adapter',
        setup(builder) {
          builder.onResolve({ filter: /^@hi-harness\/harness-adapter(?:\/.*)?$/ }, ({ path }) => {
            const subpath =
              path === '@hi-harness/harness-adapter'
                ? '.'
                : '.' + path.slice('@hi-harness/harness-adapter'.length);
            const entry = adapterManifest.exports[subpath];
            const target = entry?.['hh-bundle'] ?? entry?.import;
            if (!target) throw new Error('Adapter build does not export ' + subpath);
            return { path: resolve(adapterRoot, target) };
          });
        },
      },
    ],
    banner: {
      js: "import{createRequire as __makeRequire}from'node:module';const require=__makeRequire(import.meta.url);",
    },
  });
  if (kind === 'codex') {
    await mkdir(directory + '/.codex-plugin', { recursive: true });
    await mkdir(output + '/.agents/plugins', { recursive: true });
    await writeFile(
      directory + '/.codex-plugin/plugin.json',
      JSON.stringify(
        { name: 'hh-tools', version: '1.0.0', mcpServers: './.mcp.json', hooks: './hooks.json' },
        null,
        2,
      ),
    );
    await writeFile(
      directory + '/.mcp.json',
      JSON.stringify(
        {
          mcpServers: {
            hh_tools: {
              command: 'node',
              args: ['entry.mjs', 'mcp'],
              cwd: '.',
              env_vars: ['HH_RUNTIME_CONNECTION_FILE'],
              tools: {
                goals_list: { approval_mode: 'approve' },
                goals_get: { approval_mode: 'approve' },
              },
            },
          },
        },
        null,
        2,
      ),
    );
    await writeFile(
      directory + '/hooks.json',
      JSON.stringify(
        {
          hooks: Object.fromEntries(
            ['SessionStart', 'UserPromptSubmit', 'Stop'].map((name) => [
              name,
              [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'node "${PLUGIN_ROOT}/entry.mjs" hook',
                      timeout: 15,
                    },
                  ],
                },
              ],
            ]),
          ),
        },
        null,
        2,
      ),
    );
    await writeFile(
      output + '/.agents/plugins/marketplace.json',
      JSON.stringify(
        {
          name: 'hh-runtime-host',
          plugins: [{ name: 'hh-tools', source: { source: 'local', path: './codex' } }],
        },
        null,
        2,
      ),
    );
  } else if (kind === 'openclaw') {
    await writeFile(
      directory + '/package.json',
      JSON.stringify(
        { name: 'hh-tools', type: 'module', openclaw: { extensions: ['./entry.mjs'] } },
        null,
        2,
      ),
    );
    await writeFile(
      directory + '/openclaw.plugin.json',
      JSON.stringify(
        {
          id: 'hh-tools',
          name: 'hi harness tools',
          contracts: { tools: tools.map((tool) => tool.name) },
          configSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
        null,
        2,
      ),
    );
  }
}
console.log('Built hi harness plugins: ' + output);
