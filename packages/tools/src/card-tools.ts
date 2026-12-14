import { z } from 'zod';
import {
  goalContactDenial,
  genericFormSchema,
  genericFormTemplateId,
  questionnaireTemplateId,
  interactionLockSchema,
  type JsonValue,
  type ToolOrigin,
  type CardPayload,
} from '@hi-harness/contracts';
export { genericFormSchema } from '@hi-harness/contracts';

const option = z.union([
  z.string(),
  z.strictObject({ title: z.string().optional(), description: z.string().optional() }),
]);
const question = z.strictObject({
  type: z.enum(['single_choice', 'multiple_choice', 'ranking']).optional(),
  title: z.string().min(1),
  description: z.string().optional(),
  options: z.array(option).min(2).max(4),
  skippable: z.boolean().optional(),
  otherPlaceholder: z.string().optional(),
  instruction: z.string().optional(),
  key: z.string().optional(),
});
export const askUserInputSchema = z.strictObject({
  title: z.string().optional(),
  questions: z.union([z.array(question).min(1).max(4), question]),
});
export const formCardInput = z.object({
  input: genericFormSchema,
  interactionLock: interactionLockSchema.optional(),
});

export function deliverCard(
  type: 'questionnaire' | 'form',
  data: JsonValue,
  { origin, deliveryId: cardId }: { origin: ToolOrigin; deliveryId: string },
): { state: 'written' | 'failed'; output: JsonValue } {
  const denial = goalContactDenial(origin.goalSession === true, origin.trigger);
  if (denial) return { state: 'failed', output: { error: 'forbidden', message: denial } };
  let card: CardPayload;
  if (type === 'questionnaire') {
    const parsed = askUserInputSchema.safeParse(data);
    if (!parsed.success)
      return { state: 'failed', output: { error: 'invalid_input', message: parsed.error.message } };
    const raw = Array.isArray(parsed.data.questions)
      ? parsed.data.questions
      : [parsed.data.questions];
    const questions = raw.map((q) => ({
      ...q,
      type: q.type ?? 'single_choice',
      allowOther: true,
      options: q.options.map((o) =>
        typeof o === 'string'
          ? o
          : [o.title?.trim(), o.description?.trim()].filter(Boolean).join('：'),
      ),
    }));
    if (questions.some((q) => q.options.some((o) => !o.trim())))
      return {
        state: 'failed',
        output: { error: 'invalid_input', message: 'Options must contain text' },
      };
    const title = parsed.data.title?.trim() || questions[0]!.title;
    card = {
      cardId,
      templateId: questionnaireTemplateId,
      template: {},
      initData: { questionnaire: { title, questions } } as CardPayload['initData'],
      subject: title,
      summary: title,
    };
  } else {
    const parsed = formCardInput.safeParse(data);
    if (!parsed.success)
      return { state: 'failed', output: { error: 'invalid_input', message: parsed.error.message } };
    const { input, interactionLock } = parsed.data;
    card = {
      cardId,
      templateId: genericFormTemplateId,
      template: {},
      initData: input as CardPayload['initData'],
      subject: input.formTitle,
      summary: input.formSubtitle ?? input.formTitle,
      ...(interactionLock && { interactionLock }),
    };
  }
  return { state: 'written', output: { status: 'delivered', card: card as JsonValue } };
}
