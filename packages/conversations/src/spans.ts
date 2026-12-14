import { AsyncLocalStorage } from 'node:async_hooks';
import {
  context,
  trace,
  SpanStatusCode,
  type Context,
  type Span,
  type Attributes,
} from '@opentelemetry/api';
import type { RequestContext } from '@hi-harness/contracts';

const storage = new AsyncLocalStorage<Context>();

export function traceScope(context: RequestContext): Attributes {
  return {
    'hh.tenant.id': context.scope.tenantId,
    'hh.account.id': context.scope.accountId,
    'hh.agent.id': context.scope.agentId,
    'hh.principal.id': context.principalId,
  };
}

function finish(span: Span | undefined, failed: boolean) {
  try {
    span?.setStatus({ code: failed ? SpanStatusCode.ERROR : SpanStatusCode.OK });
    span?.end();
  } catch {
    // Observation must never change the result or capture exception text.
  }
}

/** Preserve synchronous returns as well as asynchronous actions. */
function traceAction<T>(name: string, attributes: Attributes, action: () => T): T {
  let span: Span | undefined;
  let parent: Context | undefined;
  try {
    parent = storage.getStore() ?? context.active();
    span = trace.getTracer('@hi-harness/conversations').startSpan(name, { attributes }, parent);
    parent = trace.setSpan(parent, span);
  } catch {
    return action();
  }
  const invoke = (): T => {
    let invoked = false;
    let failed = false;
    let value: T;
    let error: unknown;
    try {
      context.with(parent!, () => {
        if (invoked) return;
        invoked = true;
        try {
          value = action();
        } catch (caught) {
          failed = true;
          error = caught;
        }
      });
    } catch {
      // A broken host context manager cannot suppress or repeat a business action.
    }
    if (!invoked) return action();
    if (failed) throw error;
    return value!;
  };
  try {
    const value = storage.run(parent, invoke);
    if (value instanceof Promise) {
      return value.then(
        (result) => {
          finish(span, false);
          return result;
        },
        (error: unknown) => {
          finish(span, true);
          throw error;
        },
      ) as T;
    }
    finish(span, false);
    return value;
  } catch (error) {
    finish(span, true);
    throw error;
  }
}

export function tracedSpan<T>(
  name: string,
  attributes: Attributes,
  action: () => Promise<T>,
): Promise<T> {
  return traceAction(name, attributes, action);
}

/** Method arguments and results are deliberately never recorded. */
export function traceServiceObject<T extends object>(prefix: string, service: T): T {
  return new Proxy(service, {
    get(target, key, receiver) {
      const method: unknown = Reflect.get(target, key, receiver);
      if (typeof method !== 'function' || typeof key !== 'string') return method;
      return (...args: unknown[]) => {
        const request = args[0] as RequestContext | undefined;
        return traceAction(`${prefix}.${key}`, request?.scope ? traceScope(request) : {}, () =>
          Reflect.apply(method, target, args),
        );
      };
    },
  });
}

/** Persisted queue admission time permits restart-safe queue duration without retaining contexts. */
export function recordWait(name: string, attributes: Attributes, startTime: number) {
  try {
    const span = trace
      .getTracer('@hi-harness/conversations')
      .startSpan(
        name,
        { attributes, startTime: new Date(startTime) },
        storage.getStore() ?? context.active(),
      );
    span.setStatus({ code: SpanStatusCode.OK });
    span.end();
  } catch {
    // A recorder failure must not change queue dispatch.
  }
}
