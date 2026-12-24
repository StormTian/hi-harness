import { en, zhCN } from '../../i18n/locale-messages.js';
import type { Schedule } from '@hi-harness/contracts';

export function scheduleDisplayState(schedule: Pick<Schedule, 'state' | 'rule' | 'lastFiredAt'>) {
  if (schedule.state === 'completed' && schedule.rule.kind === 'once') {
    // An edited recurring schedule can retain a receipt from its previous rule.
    if (!schedule.lastFiredAt || Date.parse(schedule.lastFiredAt) !== Date.parse(schedule.rule.at))
      return 'missed';
  }
  return schedule.state;
}

// Default goal schedules embed runtime instructions and local paths after a localized heading.
// Keep this presentation hint separate from the instruction passed back to the scheduler.
export function defaultScheduleLabel(instruction: string) {
  if (
    !instruction.includes('<default-scheduler-task>') ||
    !instruction.includes('</default-scheduler-task>')
  )
    return;
  switch (instruction.split('\n', 1)[0]?.trim()) {
    case zhCN['settings.schedules.qualityHeading']:
    case en['settings.schedules.qualityHeading']:
      return 'settings.schedules.checkQuality';
    case zhCN['settings.schedules.reviewHeading']:
    case en['settings.schedules.reviewHeading']:
      return 'settings.schedules.dailyReview';
    case zhCN['settings.schedules.checkinHeading']:
    case en['settings.schedules.checkinHeading']:
      return 'settings.schedules.checkEvents';
  }
}

// Only remove the scheduler envelope for this occurrence. The recorded input stays intact.
export function runInstruction(input: string, plannedAt: string) {
  const prefix = `计划触发时刻：${plannedAt}\n\n`;
  return input.startsWith(prefix) ? input.slice(prefix.length) : input;
}

export function scheduleRunDuration(milliseconds: number, locale: string) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return;
  const seconds = Math.round(milliseconds / 100) / 10;
  const unit = (value: number, unit: string) =>
    new Intl.NumberFormat(locale, {
      style: 'unit',
      unit,
      unitDisplay: 'narrow',
      maximumFractionDigits: 1,
    }).format(value);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [
    hours && unit(hours, 'hour'),
    minutes && unit(minutes, 'minute'),
    (remainder || !seconds) && unit(remainder, 'second'),
  ]
    .filter(Boolean)
    .join(' ');
}
