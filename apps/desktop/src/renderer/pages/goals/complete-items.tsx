import { Button } from '@heroui/react/button';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Task } from '@hi-harness/contracts';
import { Drawer } from '../../ui/components.js';
import { t } from '../../i18n/locale.js';
import { FeedbackToast } from '../../ui/result-toast.js';

export function CompleteItems({
  items,
  agentName,
  onConfirm,
  onClose,
}: {
  items: readonly Task[];
  agentName?: string;
  onConfirm(): Promise<void>;
  onClose(): void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    cancel.current?.focus({ preventScroll: true });
  }, []);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function complete() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } catch (cause) {
      setError(
        t(
          cause instanceof Error && cause.message === 'conflict'
            ? 'desktop.task.changed'
            : 'desktop.task.updateUnconfirmed',
        ),
      );
      setBusy(false);
    }
  }
  return (
    <Drawer
      title={t('desktop.items.confirmCompletion')}
      placement="center"
      className="prd-dialog completion-check"
      focusTitleOnOpen={false}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="completion-content">
        <ul>
          {items.map((item) => (
            <li key={item.taskId}>
              <strong>{item.title}</strong>
            </li>
          ))}
        </ul>
        {items.some((item) => item.goalId) && (
          <p>
            {items.length === 1 && agentName
              ? t('desktop.items.completionAgent', { agent: agentName })
              : t('desktop.items.completionEffect')}
          </p>
        )}
      </div>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      <div className="completion-actions">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          ref={cancel}
          isDisabled={busy}
          onPress={onClose}
        >
          {t('desktop.action.cancel')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="primary"
          isDisabled={busy || !!error}
          onPress={() => void complete()}
        >
          {t(busy ? 'desktop.action.processing' : 'desktop.items.confirmCompleteAction')}
        </Button>
      </div>
    </Drawer>
  );
}
