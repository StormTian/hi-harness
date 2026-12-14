import { t } from '../../i18n/locale.js';
import { IconButton } from '../../ui/components.js';
import { useState } from 'react';
import { petActions, type PetAction, type PetCatalogItem } from '@hi-harness/contracts';
import { PetSprite } from './pet-sprite.js';
import { UiSelect } from '../../ui/ui-select.js';

const actionLabels = {
  idle: 'settings.petPreview.idle',
  working: 'settings.petPreview.working',
  waiting: 'settings.petPreview.waiting',
  failed: 'settings.petPreview.failed',
  review: 'settings.petPreview.reviewResult',
  greet: 'settings.petPreview.wave',
  dragLeft: 'settings.petPreview.dragLeft',
  dragRight: 'settings.petPreview.dragRight',
  sleeping: 'settings.petPreview.sleeping',
} as const satisfies Record<PetAction, string>;
export function PetPreview({
  item,
  source,
  compact = false,
  onError,
}: {
  item: PetCatalogItem;
  compact?: boolean;
  source?: string | ((path: string) => string);
  onError(): void;
}) {
  const definition = item.definition!;
  const [eventKey, setEventKey] = useState(0);
  const [action, setAction] = useState<PetAction>('idle');
  const [direction, setDirection] = useState<number>();
  function play(value: PetAction) {
    setDirection(undefined);
    setAction(value);
    setEventKey((previous) => previous + 1);
  }
  return (
    <>
      <div className="pet-preview-stage">
        <PetSprite
          item={item}
          {...(source ? { source } : {})}
          action={action}
          eventKey={eventKey}
          {...(direction === undefined ? {} : { direction })}
          onError={onError}
        />
      </div>
      {compact ? (
        <div className="archive-preview-action">
          <UiSelect
            label={t('settings.petPreview.previewActions')}
            value={action}
            options={petActions.map((value) => ({ value, label: t(actionLabels[value]) }))}
            onChange={(value) => play(value as PetAction)}
          />
          <IconButton
            icon="reset"
            label={t('settings.petPreview.replay')}
            onClick={() => play(action)}
          />
        </div>
      ) : (
        <div
          className="pet-action-buttons"
          role="group"
          aria-label={t('settings.petPreview.previewActions')}
        >
          {petActions.map((value) => (
            <button
              type="button"
              key={value}
              aria-pressed={action === value}
              onClick={() => play(value)}
            >
              {t(actionLabels[value])}
            </button>
          ))}
        </div>
      )}
      {definition.lookDirections && (
        <div className="pet-look">
          <UiSelect
            label={t('settings.petPreview.gazeDirection')}
            accessibleLabel={t('settings.petPreview.previewGazeDirection')}
            value={direction === undefined ? 'action' : String(direction)}
            onChange={(value) => setDirection(value === 'action' ? undefined : Number(value))}
            options={[
              { value: 'action', label: t('settings.petPreview.playAction') },
              ...definition.lookDirections.map((_, index) => ({
                value: String(index),
                label:
                  index === 0
                    ? t('settings.petPreview.straightUp')
                    : t('settings.petPreview.clockwise', { degrees: index * 22.5 }),
              })),
            ]}
          />
        </div>
      )}
      <p className="pet-hint">{t('settings.petPreview.previewAnimationsIndependentlyOfCurrent')}</p>
    </>
  );
}
