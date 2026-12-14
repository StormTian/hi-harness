import { z } from 'zod';
import { ApplicationError, type IdeaDefinition } from '@hi-harness/contracts';
import { createPromptService } from '@hi-harness/prompts';
import type { PluginRegistration } from '@hi-harness/plugin-sdk';

type BuiltInIdeaSpec = {
  definition: IdeaDefinition;
  prompt?: { id: string; version: string };
};

const builtInSpecs: readonly BuiltInIdeaSpec[] = [
  // Getting started
  {
    definition: {
      id: 'connect-apps',
      group: 'getting-started',
      placements: ['ideas', 'inspiration'],
      order: 10,
      icon: 'plug-connection',
      action: { kind: 'navigate', target: 'connections' },
      defaultLocale: 'zh-CN',
      copy: {
        title: '连接工作应用，少漏重要事件',
        description: '接入飞书、钉钉或邮箱后，消息、文档和日程里的重要事件都能自动进来。',
      },
      translations: {
        en: {
          title: 'Connect work apps to catch key events',
          description:
            'Link Feishu, DingTalk, or email so important messages, docs, and calendar updates flow in automatically.',
        },
      },
    },
  },
  {
    definition: {
      id: 'sync-memory',
      group: 'getting-started',
      placements: ['ideas', 'inspiration'],
      order: 20,
      icon: 'memory',
      defaultLocale: 'zh-CN',
      copy: {
        title: '接上你常用 Agent 的记忆',
        description:
          '自动从已连接的 Codex、OpenClaw 等工具里收集你的工作背景与偏好，免去重复介绍。',
      },
      translations: {
        en: {
          title: 'Carry over memory from your agents',
          description:
            'Gather your work context and preferences from connected tools like Codex and OpenClaw instead of starting over.',
        },
      },
    },
    prompt: { id: 'ideas.sync-memory', version: '1.0.0' },
  },
  {
    definition: {
      id: 'intro-work',
      group: 'getting-started',
      placements: ['ideas', 'inspiration'],
      order: 30,
      icon: 'robot-companion',
      defaultLocale: 'zh-CN',
      copy: {
        title: '和 {agent} 聊聊你的工作',
        description: '简单聊聊你在做什么、最怕漏掉哪类事，让 {agent} 从第一天就按你的方式配合。',
      },
      translations: {
        en: {
          title: 'Tell {agent} how you work',
          description:
            'Take a minute to share what you’re working on and what you don’t want to miss so {agent} fits your style from day one.',
        },
      },
    },
    prompt: { id: 'ideas.intro-work', version: '1.0.0' },
  },

  // Projects and tracking
  {
    definition: {
      id: 'projects',
      group: 'projects',
      placements: ['ideas', 'inspiration', 'starters'],
      order: 110,
      icon: 'goals',
      defaultLocale: 'zh-CN',
      copy: {
        title: '跟进项目，有卡点提前说',
        description: '盯住项目的群聊、文档和排期，平时安静记录，出现延期、分歧或临近截止提前提醒。',
        starterTitle: '跟进一个重点项目',
      },
      translations: {
        en: {
          title: 'Track a project and flag blockers early',
          description:
            'Follow project chats, docs, and timelines quietly, and alert me early on delays, conflicts, or approaching deadlines.',
          starterTitle: 'Track a key project',
        },
      },
    },
    prompt: { id: 'ideas.projects', version: '1.0.0' },
  },
  {
    definition: {
      id: 'messages',
      group: 'projects',
      placements: ['ideas', 'inspiration', 'starters'],
      order: 120,
      icon: 'chat',
      defaultLocale: 'zh-CN',
      copy: {
        title: '消息太多？只看重要的',
        description:
          '过滤高频群聊、消息和长文档噪音，只挑出重要变化、待你回复和超时未回的事，平时不打扰。',
        starterTitle: '只看重要消息与待回复',
      },
      translations: {
        en: {
          title: 'Too many messages? Catch what matters',
          description:
            'Filter noisy group chats, messages, and long doc threads to surface key changes, needed replies, and overdue follow-ups.',
          starterTitle: 'Catch key messages and replies',
        },
      },
    },
    prompt: { id: 'ideas.messages', version: '1.1.0' },
  },
  {
    definition: {
      id: 'meetings',
      group: 'projects',
      placements: ['ideas', 'inspiration', 'starters'],
      order: 130,
      icon: 'calendar',
      defaultLocale: 'zh-CN',
      copy: {
        title: '例会前备材料，会后盯待办',
        description: '会前整理议题和上次遗留，散会后根据纪要拆出待办和初稿，一直跟到有结果。',
        starterTitle: '跟进例会与会后待办',
      },
      translations: {
        en: {
          title: 'Prep before meetings, track action items after',
          description:
            'Pull together agendas and open items ahead of time, then turn meeting notes into tracked follow-ups and drafts.',
          starterTitle: 'Follow recurring meetings',
        },
      },
    },
    prompt: { id: 'ideas.meetings', version: '1.2.0' },
  },
  {
    definition: {
      id: 'industry-watch',
      group: 'projects',
      placements: ['ideas', 'inspiration'],
      order: 140,
      icon: 'binoculars',
      defaultLocale: 'zh-CN',
      copy: {
        title: '竞品和行业动态，有新动向再看',
        description:
          '定期关注指定产品、官网或行业变化，没实质更新不打扰，有相关新动向再整理对比发你。',
      },
      translations: {
        en: {
          title: 'Watch competitors and industry shifts',
          description:
            'Check selected products, sites, or industry updates on a schedule—stay quiet when nothing changes, and summarize what matters.',
        },
      },
    },
    prompt: { id: 'ideas.industry-watch', version: '1.0.0' },
  },
  {
    definition: {
      id: 'deadlines',
      group: 'projects',
      placements: ['ideas', 'inspiration'],
      order: 150,
      icon: 'bell',
      defaultLocale: 'zh-CN',
      copy: {
        title: '到期和截止日，提前拉你准备',
        description: '合同到期、续费、报销或材料提交等容易忘的节点，提前按阶段提醒准备，跟到办完。',
      },
      translations: {
        en: {
          title: 'Stay ahead of deadlines and renewals',
          description:
            'Track contracts, renewals, expenses, and submission dates with early prep nudges until each one is done.',
        },
      },
    },
    prompt: { id: 'ideas.deadlines', version: '1.0.0' },
  },

  // Daily work
  {
    definition: {
      id: 'daily-plan',
      group: 'daily',
      placements: ['ideas', 'inspiration'],
      order: 210,
      icon: 'checklist',
      defaultLocale: 'zh-CN',
      copy: {
        title: '每天开工，帮你理好今天的事',
        description: '汇总昨晚到今早的未读消息、邮件和当天日程，先挑出要回的人和要开的会。',
      },
      translations: {
        en: {
          title: 'Start each workday with a clear plan',
          description:
            'Review overnight messages, email, and today’s calendar to highlight who needs a reply and which meetings need prep.',
        },
      },
    },
    prompt: { id: 'ideas.daily-plan', version: '1.0.0' },
  },
  {
    definition: {
      id: 'weekly-report',
      group: 'daily',
      placements: ['ideas', 'inspiration', 'starters'],
      order: 220,
      icon: 'progress-feed',
      defaultLocale: 'zh-CN',
      copy: {
        title: '平时记进展，按时出周报',
        description: '平时默默记下你推进过的事和产出，按约定时间直接整理成周报或汇报草稿。',
        starterTitle: '平时记进展，按时出周报',
      },
      translations: {
        en: {
          title: 'Log progress quietly, draft weekly reports',
          description:
            'Keep track of what you shipped and moved forward all week, then turn it into a clean report draft right on schedule.',
          starterTitle: 'Draft my weekly report',
        },
      },
    },
    prompt: { id: 'ideas.weekly-report', version: '1.0.0' },
  },
  {
    definition: {
      id: 'clean-backlog',
      group: 'daily',
      placements: ['ideas', 'inspiration'],
      order: 230,
      icon: 'folder',
      defaultLocale: 'zh-CN',
      copy: {
        title: '整理吃灰的收藏夹和文件',
        description: '把存了很久没空看的收藏夹、本地文件和文档提炼出要点，变成能直接用的参考。',
      },
      translations: {
        en: {
          title: 'Organize dusty bookmarks and files',
          description:
            'Distill saved links, local files, and docs you’ve been meaning to read into concise, usable notes.',
        },
      },
    },
    prompt: { id: 'ideas.clean-backlog', version: '1.0.0' },
  },
];

const goalFields = z.strictObject({
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(1600),
});

export const builtInIdeas = (prompts = createPromptService()): PluginRegistration => ({
  staticConfiguration: { enabled: true },
  grants: ['ideas:register'],
  definition: {
    manifest: {
      id: 'hh-ideas',
      kind: 'extension',
      version: '1.0.0',
      contractVersion: 1,
      implementation: 'implemented',
      name: 'hi harness Ideas',
      localization: {
        defaultLocale: 'en',
        translations: { 'zh-CN': { name: 'hi harness 点子' } },
      },
      capabilities: ['ideas:register'],
    },
    async create(api) {
      for (const spec of builtInSpecs) {
        api.ideas.register(spec.definition, async (_context, selection, _signal, locale) => {
          if (!spec.prompt)
            throw new ApplicationError('invalid_request', 'This idea navigates directly');
          if (!z.strictObject({}).safeParse(selection).success)
            throw new ApplicationError('invalid_request', 'Unexpected idea selection');
          return {
            draft: (
              await prompts.render({
                id: spec.prompt.id + (locale === 'en' ? '.en' : ''),
                version: spec.prompt.version,
                variables: {},
              })
            ).text.trim(),
          };
        });
      }
      api.ideas.register(
        {
          id: 'goal',
          form: 'goal',
          placements: ['create'],
          order: 0,
          icon: 'plus',
          defaultLocale: 'zh-CN',
          copy: { title: '创建目标', description: '填写目标和希望获得的帮助。' },
          translations: {
            en: { title: 'Create goal', description: 'Describe your goal and the help you need.' },
          },
        },
        async (_context, selection, _signal, locale) => {
          const parsed = goalFields.safeParse(selection);
          if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid goal draft');
          return {
            draft: (
              await prompts.render({
                id: locale === 'en' ? 'goal.draft-create.en' : 'goal.draft-create',
                version: '1.0.0',
                variables: parsed.data,
              })
            ).text.trim(),
          };
        },
      );
    },
  },
});
