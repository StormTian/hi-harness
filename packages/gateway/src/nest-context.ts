import type { IncomingMessage } from 'node:http';
import type { RequestContext } from '@hi-harness/contracts';
import type { GatewayDependencies, HealthSnapshot } from './api.js';

export const GATEWAY = Symbol('GATEWAY');
export interface GatewayRequest extends IncomingMessage {
  route?: { path?: unknown };
  routeTemplate?: string;
  requestId: string;
  context: RequestContext;
  httpError?: unknown;
  httpErrorCode?: string;
  runtimeConnection?: {
    trigger: 'activation' | 'retry';
    outcome: 'ready' | 'recovering' | 'unavailable';
    failureCode?: import('@hi-harness/contracts').ChatProfile['connectionFailure'];
  };
}

/** Authentication supplies identity; correlation is owned by the network entry point. */
export function requestContext(identity: RequestContext, requestId: string): RequestContext {
  return { ...identity, requestId, traceId: requestId };
}
export interface GatewayContext {
  dependencies: GatewayDependencies | undefined;
  health: HealthSnapshot;
  active: Set<Promise<void>>;
  draining: boolean;
  allowRegistration: boolean;
}
