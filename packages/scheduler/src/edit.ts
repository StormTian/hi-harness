import type { Schedule, SchedulePatch } from '@hi-harness/contracts';

// A state or instruction change must not re-anchor an unchanged interval.
export function changedScheduleFields(
  current: Schedule,
  patch: Pick<SchedulePatch, 'rule' | 'timezone' | 'instruction' | 'state'>,
) {
  const changes: SchedulePatch = {};
  if (patch.timezone && patch.timezone !== current.timezone) changes.timezone = patch.timezone;
  if (patch.instruction !== undefined && patch.instruction !== current.instruction)
    changes.instruction = patch.instruction;
  if (patch.rule && JSON.stringify(patch.rule) !== JSON.stringify(current.rule))
    changes.rule = patch.rule;
  if (patch.state && patch.state !== current.state) changes.state = patch.state;
  return changes;
}
