import { AsyncLocalStorage } from 'node:async_hooks';
import { dataScopeKey, type ModelUsageSource, type RequestContext } from '@hi-harness/contracts';

const sourceContext = new AsyncLocalStorage<{
  scope: string;
  principalId: string;
  source: ModelUsageSource;
}>();

/** Only direct asynchronous work inherits attribution; automatic schedulers must set their own source. */
export function withModelUsageSource<T>(
  context: RequestContext,
  source: ModelUsageSource,
  operation: () => T,
): T {
  return sourceContext.run(
    { scope: dataScopeKey(context.scope), principalId: context.principalId, source },
    operation,
  );
}

export function currentModelUsageSource(context: RequestContext): ModelUsageSource | undefined {
  const current = sourceContext.getStore();
  return current?.scope === dataScopeKey(context.scope) &&
    current.principalId === context.principalId
    ? current.source
    : undefined;
}
