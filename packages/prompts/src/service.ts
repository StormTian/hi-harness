import { readPackageText } from '@hi-harness/fs';
import type { PromptDescriptor, PromptService } from './api.js';
import { promptManifest } from './manifest.js';

// The versioned product templates mix delivery instructions with general Goal and Task rules.
// Select from the template before substituting values such as user-authored follow-up drafts.
function withoutOutputInstructions(template: string) {
  return template
    .split(/\n\n/)
    .flatMap((paragraph) => {
      if (paragraph.trim() === '### Unified output') return [];
      if (!paragraph.includes('request_output')) return [paragraph];
      if (
        /^(In normal Main and Goal turns|Only a final recovery turn|For every agent-loop directly initiated|Submit proactive output candidates|Submit user-facing text)/.test(
          paragraph,
        )
      )
        return [];
      // Mixed paragraphs also carry rules about file paths, internal handoffs and consent.
      // Keep those rules, including when the user cannot answer through this session.
      const mixed = paragraph
        .replace(
          'Before using request_output, asking a questionnaire, or delivering results, consider',
          'Consider',
        )
        .replace('When delivering a file through request_output,', 'When delivering a file,');
      const sentences = mixed
        .split(/(?<=\.) /)
        .filter(
          (sentence) =>
            !sentence.includes('request_output') &&
            !/^(Use the corresponding content.type for questionnaires|Offer a questionnaire only|Use content.type=questionnaire|If a questionnaire is unavailable|Do not also request a typed answer)/.test(
              sentence,
            ),
        );
      return [sentences.join(' ')];
    })
    .join('\n\n');
}

export function createPromptService(
  manifest: readonly PromptDescriptor[] = promptManifest,
  root: URL = new URL('./', import.meta.url),
): PromptService {
  return {
    async render(input) {
      const descriptor = manifest.find(
        (item) => item.id === input.id && item.version === input.version,
      );
      if (!descriptor) throw new Error('Unknown prompt version: ' + input.id + '@' + input.version);
      for (const variable of descriptor.variables)
        if (typeof input.variables[variable] !== 'string')
          throw new Error('Missing prompt variable: ' + variable);
      const template = await readPackageText(new URL(descriptor.templatePath, root));
      const selected =
        input.requestOutputAvailable === false ? withoutOutputInstructions(template) : template;
      const text = selected.replace(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g, (_match, name: string) => {
        const value = input.variables[name];
        if (value === undefined) throw new Error('Unknown prompt variable: ' + name);
        return value;
      });
      return { id: input.id, version: input.version, text };
    },
  };
}

interface ChoiceQuestion {
  id: string;
  instructions: string;
}

/** Attach each product question's criteria before a native provider encodes it on the wire. */
export async function renderDecisionChoices(
  routing: readonly ChoiceQuestion[],
  memory: readonly ChoiceQuestion[] = [],
  memoryCriteria?: Record<'record' | 'trash', string>,
) {
  const prompts = createPromptService();
  async function renderGroup(questions: readonly ChoiceQuestion[], memoryOnly: boolean) {
    if (!questions.length) return [];
    if (memoryOnly && memoryCriteria)
      return questions.map(({ id, instructions }) => ({
        id,
        instructions,
        criteria: memoryCriteria,
      }));
    const prompt = await prompts.render({
      id: 'decision.criteria',
      version: memoryOnly ? '1.3.0' : '1.0.0',
      variables: {},
    });
    const criteria: Record<string, string> = JSON.parse(prompt.text);
    const choices = memoryOnly
      ? Object.fromEntries(
          Object.entries(criteria).filter(([tag]) => tag === 'record' || tag === 'trash'),
        )
      : criteria;
    return questions.map(({ id, instructions }) => ({ id, instructions, criteria: choices }));
  }
  const [routes, memories] = await Promise.all([
    renderGroup(routing, false),
    renderGroup(memory, true),
  ]);
  return [...routes, ...memories];
}
