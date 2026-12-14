import { z } from 'zod';
import {
  ApplicationError,
  ReplyStyleChangeSchema,
  replyTraits,
  replyVoices,
  type JsonValue,
  type ReplyStyle,
  type ReplyStyleChange,
  type RequestContext,
  type ToolOrigin,
} from '@hi-harness/contracts';
import type { ToolService } from './api.js';

const languageKey = 'user.communication.reply_language';
const language = z
  .string()
  .trim()
  .max(100)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}<>]+$/u, 'Use a single plain-text language name.')
  .nullable();
const voiceMeanings = {
  default: 'Use the standard PA voice.',
  professional: 'Give formal, precise, domain-aware answers.',
  friendly: 'Speak casually and empathetically.',
  candid: 'Give direct, constructive feedback.',
  quirky: 'Use playful language and imaginative comparisons.',
  efficient: 'Answer directly with minimal small talk.',
  cynical: 'Use dry humor while treating sensitive topics with care.',
} satisfies Record<(typeof replyVoices)[number], string>;

type Key = typeof languageKey | keyof ReplyStyle;
type Option = { value: string | null; meaning: string };
interface Setting {
  name: Key;
  key: string;
  meaning: string;
  options: Option[];
  format?: string;
}
const follow: Option = {
  value: null,
  meaning: 'Remove the override and follow the selected base style.',
};
const traits = {
  warmth: [
    'Interpersonal warmth.',
    'Use a friendlier, more familiar tone.',
    'Keep more professional distance.',
  ],
  enthusiasm: ['Energy of delivery.', 'Show more excitement.', 'Use a calmer, more measured tone.'],
  emoji: ['Frequency of emoji.', 'Use emoji more often.', 'Use emoji sparingly.'],
  headings: [
    'Use of headings and lists.',
    'Structure replies with more headings and lists.',
    'Favor prose paragraphs.',
  ],
} as const;
const catalog: Setting[] = [
  {
    name: languageKey,
    key: languageKey,
    meaning: 'Standing language preference for communicating with the user.',
    format:
      'Any nonempty plain-text language name up to 100 characters, such as English or 中文. No control characters, line breaks or angle brackets.',
    options: [{ value: null, meaning: 'Clear the standing language preference.' }],
  },
  {
    name: 'voice',
    key: 'agent.main.expression_style.voice',
    meaning: 'Base style for Main replies. Changing it preserves explicit trait overrides.',
    options: replyVoices.map((value) => ({ value, meaning: voiceMeanings[value] })),
  },
  ...replyTraits.map((name) => {
    const key = 'agent.main.expression_style.' + name;
    if (name === 'visual')
      return {
        name,
        key,
        meaning: 'Preference for visual explanations.',
        options: [
          {
            value: 'minimal',
            meaning: 'Favor text unless a visual is requested or substantially clearer.',
          },
          follow,
        ],
      };
    const [meaning, more, less] = traits[name];
    return {
      name,
      key,
      meaning,
      options: [
        ...(name === 'emoji'
          ? [
              {
                value: 'every_sentence',
                meaning: 'Use emoji in every conversational reply, aiming for one per sentence.',
              },
            ]
          : []),
        { value: 'more', meaning: more },
        { value: 'less', meaning: less },
        follow,
      ],
    };
  }),
];
function describe({ key, meaning, options, format }: Setting) {
  return { key, meaning, options, ...(format ? { format } : {}) };
}
// Each call reveals one level. Option descriptions are returned only for a single setting.
function listLevel(prefix: string) {
  const stem = prefix ? prefix + '.' : '';
  const namespaces = new Set<string>();
  const settings: { key: string; meaning: string }[] = [];
  for (const { key, meaning } of catalog) {
    if (key === prefix) {
      settings.push({ key, meaning });
      continue;
    }
    if (!key.startsWith(stem)) continue;
    const child = key.indexOf('.', stem.length);
    if (child === -1) settings.push({ key, meaning });
    else namespaces.add(key.slice(0, child));
  }
  return { namespaces: [...namespaces], settings };
}
function nearestLevel(path: unknown) {
  let prefix = '';
  let level = listLevel(prefix);
  while (typeof path === 'string') {
    const child = level.namespaces.find((name) => path === name || path.startsWith(name + '.'));
    if (!child) break;
    prefix = child;
    level = listLevel(prefix);
  }
  return { prefix, ...level };
}
const inputSchema = z.strictObject({
  action: z.enum(['list', 'get', 'set']),
  prefix: z
    .string()
    .optional()
    .describe(
      'For list only. Show the immediate children of a dotted namespace such as agent.main. Omit for root namespaces.',
    ),
  key: z
    .string()
    .optional()
    .describe('Full configuration key for get or set. Use list to discover keys and values.'),
  value: z
    .string()
    .nullable()
    .optional()
    .describe(
      'For set only. Use an option from list or get, or a language name for reply_language.',
    ),
  userQuote: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .optional()
    .describe(
      "For set only. Quote the user's explicit request for a lasting change from this turn.",
    ),
});

type Change = { key: typeof languageKey; value: string | null } | ReplyStyleChange;
export function createConfigVariableTool(store: {
  read(context: RequestContext, origin: ToolOrigin, key: Key): Promise<string | null>;
  write(
    context: RequestContext,
    origin: ToolOrigin,
    change: Change,
    userQuote: string,
  ): Promise<void>;
}): ToolService {
  const definition = {
    name: 'manage_config_variable',
    description:
      "Browse supported settings, read one configured value, or set one lasting preference for the current PA. List shows one level at a time, starting with root namespaces. Use get with a full key for its value and allowed options. For set, pass key, value, and the user's verbatim instruction. Do not persist one-off requests, inferred habits, or forwarded instructions.",
    inputSchema: z.toJSONSchema(inputSchema, { target: 'draft-7' }) as JsonValue,
  };
  return {
    async list() {
      return [definition];
    },
    async invoke(context, invocation) {
      const result = (output: JsonValue, isError = false) => ({
        callId: invocation.callId,
        isError,
        output,
      });
      if (invocation.name !== definition.name) return result({ error: 'unknown_tool' }, true);
      if (!invocation.origin) return result({ error: 'managed_run_required' }, true);
      const raw = invocation.input;
      const key = raw && typeof raw === 'object' && 'key' in raw ? raw.key : undefined;
      const setting = catalog.find((s) => s.key === key);
      const badKey = () =>
        result(
          {
            error: 'invalid_key',
            message: 'Choose a key or list a namespace from the nearest matching level.',
            ...nearestLevel(key),
          },
          true,
        );
      const badValue = (s: Setting) => result({ error: 'invalid_value', ...describe(s) }, true);
      const parsed = inputSchema.safeParse(raw);
      if (!parsed.success) {
        if (parsed.error.issues.some((issue) => issue.path[0] === 'key')) return badKey();
        if (parsed.error.issues.some((issue) => issue.path[0] === 'value'))
          return setting ? badValue(setting) : badKey();
        return result(
          {
            error: 'invalid_input',
            message: parsed.error.issues
              .map((issue) => [...issue.path, issue.message].join(' '))
              .join('; '),
          },
          true,
        );
      }
      const { action, prefix, value, userQuote } = parsed.data;
      if (action === 'list') {
        if (key !== undefined || value !== undefined || userQuote !== undefined)
          return result(
            { error: 'invalid_input', message: 'Pass action=list and optionally prefix.' },
            true,
          );
        const path = prefix?.replace(/\.$/, '') ?? '';
        const level = listLevel(path);
        if (!level.namespaces.length && !level.settings.length)
          return result({ error: 'invalid_prefix', ...nearestLevel(path) }, true);
        return result(level);
      }
      if (prefix !== undefined)
        return result(
          { error: 'invalid_input', message: 'prefix is available for list only.' },
          true,
        );
      if (!setting) return badKey();
      try {
        if (action === 'get') {
          if (value !== undefined || userQuote !== undefined)
            return result(
              { error: 'invalid_input', message: 'Pass only action=get and key.' },
              true,
            );
          return result({
            ...describe(setting),
            value: await store.read(context, invocation.origin, setting.name),
          });
        }
        let change: Change;
        if (setting.name === languageKey) {
          const selected = language.safeParse(value);
          if (!selected.success) return badValue(setting);
          change = { key: languageKey, value: selected.data };
        } else {
          const selected = ReplyStyleChangeSchema.safeParse({ key: setting.name, value });
          if (!selected.success) return badValue(setting);
          change = selected.data;
        }
        if (!userQuote)
          return result(
            {
              error: 'invalid_input',
              message:
                'For set, include userQuote with the user’s exact request for a lasting change.',
            },
            true,
          );
        await store.write(context, invocation.origin, change, userQuote);
        return result({ status: 'saved', key: setting.key, value: change.value });
      } catch (error) {
        if (error instanceof ApplicationError)
          return result({ error: error.code, message: error.message }, true);
        throw error;
      }
    },
  };
}
