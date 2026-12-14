import type { RequestContext, RunOwner } from '@hi-harness/contracts';
export interface ActionRequest {
  owner: RunOwner;
  action: string;
  resource: string;
  parametersDigest: string;
}
export type PolicyDecision =
  | { outcome: 'allow'; grantRef: string; expiresAt: string }
  | { outcome: 'deny' | 'approval_required'; reason: string };
export interface PolicyService {
  evaluate(context: RequestContext, request: ActionRequest): Promise<PolicyDecision>;
}
