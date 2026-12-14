import type { OpenCodeBridgePluginInput } from '@hi-harness/harness-driver-opencode/contract';
import {
  bridgeRequest,
  createBridgeToolExtension,
  type Snapshot,
} from '@hi-harness/harness-adapter/driver';
import { createOpenCodePlugin, type OpenCodePluginHooks } from './opencode.js';

export function createOpenCodeBridgePlugin({
  connection,
}: OpenCodeBridgePluginInput): () => Promise<OpenCodePluginHooks> {
  return async () => {
    const tools = await bridgeRequest<Snapshot['tools']>(connection, '/catalog');
    const hooks = await createOpenCodePlugin({
      extension: createBridgeToolExtension(connection, tools),
    })();
    hooks['experimental.chat.system.transform'] = async (input, output) => {
      if (!input.sessionID) return;
      const snapshot = await bridgeRequest<Snapshot | null>(
        connection,
        '/sessions/' + encodeURIComponent(input.sessionID),
      );
      if (snapshot?.systemPrompt)
        output.system.splice(0, output.system.length, snapshot.systemPrompt);
    };
    return hooks;
  };
}
