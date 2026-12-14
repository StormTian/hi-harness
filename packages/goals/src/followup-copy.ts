import type { FollowupPlan, IdeaLocale } from '@hi-harness/contracts';

type TrackingSource = NonNullable<FollowupPlan['tracking']>['sources'][number];

interface FollowupCopy {
  title(title: string): string;
  source(source: TrackingSource): string;
  reference(ref: string): string;
  schedule(title: string, suffix: string): string;
  confirmed: string;
  trigger: string;
  scheduleUnavailable: string;
  planChanged: string;
  missingSources: string;
}

const messages: Record<IdeaLocale, FollowupCopy> = {
  'zh-CN': {
    title: (title) => `跟进「${title}」`,
    source: ({ ref, finding, retrieval }) =>
      `跟进来源：${ref}\n已查到：${finding}\n后续取数：${retrieval}`,
    reference: (ref) => `参考资料：${ref}`,
    schedule: (title, suffix) =>
      `按目标「${title}」的最新跟进约定检查资料和进展；有结果或需要决定的事项时编写动态。${suffix}`,
    confirmed: '已确认跟进。请沿已确认的目标、口径和资料继续核对，记录初始进展并视情况编写动态。',
    trigger: '开始按已确认的口径跟进目标',
    scheduleUnavailable: '定时跟进暂不可用，请稍后核对',
    planChanged: '请等待整理完成后确认最新方案',
    missingSources: '请先核实可用的数据来源并对齐跟踪方式',
  },
  en: {
    title: (title) => `Follow up on “${title}”`,
    source: ({ ref, finding, retrieval }) =>
      `Source: ${ref}\nFinding: ${finding}\nHow to check again: ${retrieval}`,
    reference: (ref) => `Reference: ${ref}`,
    schedule: (title, suffix) =>
      [
        `Check the sources and progress for “${title}” using the latest agreed plan. Post an update when there is a result or a decision to make.`,
        suffix,
      ]
        .filter(Boolean)
        .join(' '),
    confirmed:
      'Follow-up confirmed. Use the agreed goal, criteria, and sources to check progress. Record the initial findings and post an update when appropriate.',
    trigger: 'Start following the goal using the agreed criteria',
    scheduleUnavailable: 'Scheduled follow-up is unavailable. Please check again later.',
    planChanged: 'Wait for preparation to finish, then confirm the latest plan.',
    missingSources: 'Verify the available sources and agree on how to track progress first.',
  },
};

export function followupCopy(locale: IdeaLocale = 'zh-CN') {
  return messages[locale];
}
