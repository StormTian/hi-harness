import { AsyncLocalStorage } from 'node:async_hooks';
import {
  context,
  trace,
  SpanStatusCode,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import type { Diagnostic, Observation } from './api.js';

type Attributes = Record<string, string | boolean>;
type Outcome = Diagnostic['outcome'];
/** Read-only, payload-free instrumentation. No provider, exporter or global state ownership. */
export class Observer {
  private readonly storage = new AsyncLocalStorage<Context>();
  private readonly tracer: Tracer | false;
  private readonly sink;
  constructor(
    options?: Observation,
    private readonly attributes: Attributes = {},
  ) {
    this.sink = typeof options === 'function' ? options : options?.observe;
    this.tracer =
      (typeof options === 'object' ? options.tracer : undefined) ??
      trace.getTracer('@hi-harness/harness-adapter');
  }
  emit(operation: string, outcome: Outcome, sessionId?: string): void {
    try {
      const result: unknown = this.sink?.(
        Object.freeze({ operation, outcome, ...(sessionId ? { sessionId } : {}) }),
      );
      // Async observers cannot become unhandled rejections or block an operation.
      if (result && typeof (result as Promise<void>).then === 'function')
        void Promise.resolve(result).catch(() => {});
    } catch {
      /* Observation never controls actions. */
    }
  }
  private begin(operation: string, attributes: Attributes): { span?: Span; context?: Context } {
    if (!this.tracer) return {};
    try {
      const parent = this.storage.getStore() ?? context.active();
      const span = this.tracer.startSpan(
        'harness.' + operation,
        { attributes: { ...this.attributes, ...attributes } },
        parent,
      );
      return { span, context: trace.setSpan(parent, span) };
    } catch {
      return {};
    }
  }
  private end(span: Span | undefined, outcome: Outcome): void {
    try {
      span?.setAttribute('hh.outcome', outcome);
      span?.setStatus({
        code:
          outcome === 'failed'
            ? SpanStatusCode.ERROR
            : outcome === 'completed'
              ? SpanStatusCode.OK
              : SpanStatusCode.UNSET,
      });
      span?.end();
    } catch {
      /* Export failures cannot alter results. */
    }
  }
  private within<T>(parent: Context, action: () => T): T {
    return this.storage.run(parent, () => {
      let invoked = false,
        failed = false,
        value: T,
        error: unknown;
      try {
        context.with(parent, () => {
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
        /* A broken host ContextManager cannot suppress or repeat the action. */
      }
      if (!invoked) return action();
      if (failed) throw error;
      return value!;
    });
  }
  interval(operation: string, attributes: Attributes) {
    const { span } = this.begin(operation, attributes);
    return (outcome: Outcome, details?: Attributes) => {
      try {
        if (details) span?.setAttributes(details);
      } catch {
        /* Read-only observation. */
      }
      this.end(span, outcome);
    };
  }
  sync<T>(operation: string, attributes: Attributes, action: () => T): T {
    const scope = this.begin(operation, attributes);
    try {
      const value = scope.context ? this.within(scope.context, action) : action();
      this.end(scope.span, 'completed');
      return value;
    } catch (error) {
      this.end(scope.span, 'failed');
      throw error;
    }
  }
  async async<T>(
    operation: string,
    attributes: Attributes,
    action: () => Promise<T>,
    outcome: (result: T) => Outcome = () => 'completed',
    failure: () => Outcome = () => 'failed',
    resultAttributes?: (result: T) => Attributes,
  ): Promise<T> {
    const scope = this.begin(operation, attributes);
    try {
      const value = await (scope.context ? this.within(scope.context, action) : action());
      try {
        if (resultAttributes) scope.span?.setAttributes(resultAttributes(value));
      } catch {
        /* read-only */
      }
      this.end(scope.span, outcome(value));
      return value;
    } catch (error) {
      this.end(scope.span, failure());
      throw error;
    }
  }
  /** Bind a native/HTTP callback to its real in-flight operation, not its receiving task. */
  bind<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
    const parent = this.storage.getStore();
    return parent ? (...args) => this.within(parent, () => callback(...args)) : callback;
  }
}
