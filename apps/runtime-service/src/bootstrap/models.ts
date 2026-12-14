import { ApplicationError, type ModelProviderResolver } from '@hi-harness/contracts';
import type { RuntimeServiceConfig } from '../api.js';

/** Only injected into trusted backend adapters, never attached to Gateway dependencies. */
export function modelProviderResolver(
  models: RuntimeServiceConfig['models'],
): ModelProviderResolver {
  const configured = structuredClone(models);
  return {
    get(providerId = configured.defaultProvider) {
      if (!providerId || !Object.hasOwn(configured.providers, providerId))
        throw new ApplicationError(
          'unavailable',
          'Requested model provider is not configured or enabled',
        );
      return structuredClone(configured.providers[providerId]!);
    },
  };
}
