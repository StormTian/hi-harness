import { Chip, type ChipVariants } from '@heroui/react/chip';
import type { GoalSummary } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';

const goalStatus = {
  active: { label: 'desktop.task.inProgress', color: 'accent' },
  paused: { label: 'desktop.task.paused', color: 'warning' },
  achieved: { label: 'desktop.task.completed', color: 'success' },
  cancelled: { label: 'desktop.goal.ended', color: 'default' },
} as const satisfies Record<
  GoalSummary['state'],
  { label: Parameters<typeof t>[0]; color: NonNullable<ChipVariants['color']> }
>;

export function GoalStatusChip({ state, id }: { state: GoalSummary['state']; id?: string }) {
  const { label, color } = goalStatus[state];
  return (
    <Chip id={id} size="sm" variant="soft" color={color}>
      <Chip.Label>{t(label)}</Chip.Label>
    </Chip>
  );
}
