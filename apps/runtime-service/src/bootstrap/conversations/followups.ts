import { createIdeaGuidance } from '@hi-harness/goals';
import { createFollowupToolService } from '@hi-harness/tools';
export function createRuntimeFollowups(ports: Parameters<typeof createIdeaGuidance>[0]) {
  const guidance = createIdeaGuidance(ports);
  return {
    bindings: guidance.bindings,
    promptDrafts: guidance.promptDrafts,
    tools: createFollowupToolService(guidance),
  };
}
