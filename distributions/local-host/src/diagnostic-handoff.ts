import { z } from 'zod';
import type { RequestContext } from '@hi-harness/contracts';

export const reportOwnerSchema = z.object({
  scope: z.object({ tenantId: z.string(), accountId: z.string(), agentId: z.string() }),
  principalId: z.string(),
});

export type ReportOwner = Pick<RequestContext, 'scope' | 'principalId'>;

export function sameReportOwner(a: ReportOwner, b: ReportOwner) {
  return (
    a.principalId === b.principalId &&
    a.scope.accountId === b.scope.accountId &&
    a.scope.agentId === b.scope.agentId &&
    a.scope.tenantId === b.scope.tenantId
  );
}

export function serviceOrigin(value: string) {
  const url = new URL(value);
  const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
  ) {
    throw new Error('monitoring_invalid_service');
  }
  return url.origin;
}

const capability = reportOwnerSchema.extend({ available: z.boolean() });
const receipt = z.object({ reportId: z.string() });

export function diagnosticSession(url: string, agentId: string, token: string) {
  const origin = serviceOrigin(url);
  const endpoint = origin + '/v1/diagnostics/reports';
  const controller = new AbortController();
  const headers = { Authorization: 'Bearer ' + token, 'X-Agent-Id': agentId };
  const signal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
  return {
    origin,
    owner: undefined as ReportOwner | undefined,
    matches: (nextOrigin: string, nextAgent?: string, nextToken?: string) =>
      origin === nextOrigin && agentId === nextAgent && token === nextToken,
    close() {
      controller.abort();
    },
    async inspect() {
      const response = await fetch(endpoint, { headers, signal: signal(), redirect: 'error' });
      if (!response.ok) throw new Error('monitoring_service_unavailable');
      const status = capability.parse(await response.json());
      if (agentId !== status.scope.agentId) throw new Error('monitoring_identity_changed');
      return status;
    },
    async submit(id: string, report: string) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: report,
        signal: signal(),
        redirect: 'error',
      });
      if (response.status !== 202 || receipt.parse(await response.json()).reportId !== id)
        throw new Error('monitoring_receipt_unconfirmed');
    },
  };
}
