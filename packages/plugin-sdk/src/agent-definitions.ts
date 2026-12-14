import { ApplicationError, type AgentDefineProvider } from '@hi-harness/contracts';
import type { CreateAgentDefineProviderInput } from './api.js';

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Trusted startup catalog. Configuration cannot import code or grant extension capabilities. */
export async function createAgentDefineProvider(
  input: CreateAgentDefineProviderInput,
): Promise<AgentDefineProvider> {
  const ids = new Set<string>();
  for (const { manifest } of input.plugins) {
    if (
      !/^[a-z][a-z0-9-]{0,63}$/.test(manifest.id) ||
      manifest.kind !== 'agent-definition' ||
      manifest.contractVersion !== 1 ||
      manifest.implementation === 'scaffold' ||
      ids.has(manifest.id)
    )
      throw new Error('Invalid or duplicate AgentDefineProvider registration');
    ids.add(manifest.id);
  }
  const plugin = input.plugins.find((item) => item.manifest.id === input.providerId);
  if (!plugin) throw new Error('agent.provider is not registered by the host');
  let provider: AgentDefineProvider;
  try {
    provider = await plugin.create({
      config: freeze(structuredClone(input.config)),
      baseDirectory: input.baseDirectory,
    });
    if (
      typeof provider?.resolve !== 'function' ||
      (provider.close !== undefined && typeof provider.close !== 'function')
    )
      throw new Error();
  } catch {
    // A remote provider may include credentials in SDK errors.
    throw new Error('AgentDefineProvider initialization failed; check agent.provider/config');
  }
  let closing: Promise<void> | undefined;
  return {
    async resolve(context, request) {
      if (closing) throw new ApplicationError('unavailable', 'AgentDefineProvider is closed');
      return provider.resolve(context, request);
    },
    close() {
      closing ??= Promise.resolve().then(async () => {
        try {
          await provider.close?.();
        } catch {
          throw new Error('AgentDefineProvider shutdown failed');
        }
      });
      return closing;
    },
  };
}
