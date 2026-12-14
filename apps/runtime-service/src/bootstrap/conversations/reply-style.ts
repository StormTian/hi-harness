import type { ReplyStyle } from '@hi-harness/contracts';
import { createLogger } from '@hi-harness/observability';
import { renderReplyStyle } from '@hi-harness/prompts';

const log = createLogger('runtime-service');

// Optional personalization shares one wait budget across the scoped read and template render.
export async function prepareMainReplyStyle(
  read: (signal: AbortSignal) => Promise<ReplyStyle>,
): Promise<string | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const style = await read(controller.signal);
        controller.signal.throwIfAborted();
        return Object.keys(style).length ? renderReplyStyle(style) : '';
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(controller.signal.reason);
        }, 100);
      }),
    ]);
  } catch (error) {
    log.warn('reply_style.fallback', {
      reason: controller.signal.aborted
        ? 'timeout'
        : error instanceof Error
          ? error.name
          : 'read_or_render_error',
    });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
