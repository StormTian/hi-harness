import { join } from 'node:path';
import { prepareAgentWorkspace, readLocalConfigText, writePrivateTextFile } from '@hi-harness/fs';
import type { AgentDefinition, RequestContext } from '@hi-harness/contracts';

export const enterpriseContextFile = 'enterprise-context.md';
export const enterpriseContextMaxChars = 12_000;
// The UTF-8 reader must accept every string that the renderer can write.
const enterpriseContextMaxBytes = enterpriseContextMaxChars * 3 + 1;

const refreshes = new Map<string, { attemptedAt: number; pending: Promise<void> | undefined }>();

export type EnterpriseContextLoader = (
  context: RequestContext,
  agent: AgentDefinition,
) => Promise<string | undefined>;

export async function writeEnterpriseContext(
  agent: Pick<AgentDefinition, 'workspace'>,
  markdown: string,
): Promise<void> {
  if (markdown.length > enterpriseContextMaxChars) throw new Error('enterprise_context_too_large');
  await prepareAgentWorkspace(agent.workspace);
  await writePrivateTextFile(join(agent.workspace, enterpriseContextFile), markdown);
}

/** Load enterprise data at hi harness initialization and atomically publish the generated file. */
export async function initializeEnterpriseContext(
  context: RequestContext,
  agent: AgentDefinition,
  loader?: EnterpriseContextLoader,
): Promise<void> {
  if (!loader) return;
  const key = JSON.stringify([
    context.scope.tenantId,
    context.scope.accountId,
    context.scope.agentId,
    agent.workspace,
  ]);
  const previous = refreshes.get(key);
  if (previous?.pending) return previous.pending;
  const now = Date.now();
  if (previous && now - previous.attemptedAt < 24 * 60 * 60 * 1000) return;
  // Failed or empty attempts also cool down, preserving any previously written profile.
  const refresh = { attemptedAt: now, pending: undefined as Promise<void> | undefined };
  refreshes.set(key, refresh);
  refresh.pending = (async () => {
    const profile = await loader(context, structuredClone(agent));
    if (profile) await writeEnterpriseContext(agent, profile);
  })();
  try {
    await refresh.pending;
  } finally {
    refresh.pending = undefined;
  }
}

/** Read the generated file for prompt injection. Missing files are intentionally omitted. */
export async function readEnterpriseContext(
  agent: Pick<AgentDefinition, 'workspace'>,
): Promise<string> {
  const content = await readLocalConfigText(join(agent.workspace, enterpriseContextFile), {
    optional: true,
    maxBytes: enterpriseContextMaxBytes,
  });
  const rendered = (content ?? '').trim();
  if (rendered.length > enterpriseContextMaxChars) throw new Error('enterprise_context_too_large');
  return rendered;
}
