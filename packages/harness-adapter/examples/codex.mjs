import { homedir } from 'node:os';
import { join } from 'node:path';
import { FileSessionBindings } from '@hi-harness/harness-adapter';
import { createNativePlugin } from '@hi-harness/harness-adapter/native-plugins';
import { extension } from './extension.mjs';

const bindings = new FileSessionBindings(
  process.env.HH_ADAPTER_STATE_DIR ??
    join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'hh-harness-adapter'),
);
const plugin = createNativePlugin('codex', { extension, bindings });
if (process.argv[2] === 'mcp') plugin.serveStdio();
else if (process.argv[2] === 'hook') {
  try {
    let body = '';
    for await (const bytes of process.stdin) {
      body += bytes;
      if (Buffer.byteLength(body) > 1048576) throw new Error('Hook input too large');
    }
    process.stdout.write(JSON.stringify(await plugin.handleHook(JSON.parse(body))));
  } catch {
    process.stderr.write('Harness example hook rejected\n');
    process.exitCode = 2;
  } finally {
    await plugin.dispose();
  }
} else throw new Error('Expected mcp or hook mode');
