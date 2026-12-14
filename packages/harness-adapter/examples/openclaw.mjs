import { homedir } from 'node:os';
import { join } from 'node:path';
import { FileSessionBindings } from '@hi-harness/harness-adapter';
import { createNativePlugin } from '@hi-harness/harness-adapter/native-plugins';
import { extension } from './extension.mjs';

const bindings = new FileSessionBindings(
  process.env.HH_ADAPTER_STATE_DIR ??
    join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'hh-harness-adapter'),
);
export default createNativePlugin('openclaw', { extension, options: { bindings } });
