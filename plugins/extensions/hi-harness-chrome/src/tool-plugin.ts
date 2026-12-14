import { ApplicationError, type RequestContext, type ToolInvocation } from '@hi-harness/contracts';
import type { createLiveBrowserState } from './live-state.js';

export async function invokeBrowserTool(
  session: Pick<ReturnType<typeof createLiveBrowserState>, 'paired' | 'tools'> | undefined,
  ctx: RequestContext,
  call: ToolInvocation,
) {
  if (!session?.paired(ctx)) throw new ApplicationError('forbidden', 'Pairing required');
  const result = await session.tools.invoke(ctx, call);
  if (result.isError)
    throw new ApplicationError(
      'invalid_request',
      typeof result.output === 'object' && result.output && 'error' in result.output
        ? [result.output.error, result.output.hint]
            .filter((part) => typeof part === 'string')
            .join(' · ')
        : 'Browser operation failed',
    );
  return result.output;
}
