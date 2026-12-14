import { desktopBridge } from '../../host/desktop-bridge.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { t } from '../../i18n/locale.js';
import { useCallback, useState } from 'react';
import type { MessageEventReference } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { desktopIdentity } from '../../host/account-client.js';
import { Icon } from '../../ui/components.js';
import { DecisionRequestDrawer } from './cards/decision-request.js';

export async function copyRequest(body: string) {
  const bridge = desktopBridge();
  if (bridge)
    await bridge.postMessage({ method: 'copyText', text: body, identity: desktopIdentity() });
  else await navigator.clipboard.writeText(body);
}

export function EventReference({ reference }: { reference: MessageEventReference }) {
  const [open, setOpen] = useState(false);
  const load = useCallback(
    (eventId: string) => client.eventRequest(eventId, reference.decisionBatchId),
    [reference.decisionBatchId],
  );
  return (
    <>
      <button
        type="button"
        className="event-reference"
        data-ui-tooltip={reference.title}
        aria-label={t('desktop.eventReference.viewOriginal', { name: String(reference.title) })}
        onClick={() => setOpen(true)}
      >
        <Icon name="file" />
        <span>{t('desktop.eventReference.originalTitle', { name: reference.title })}</span>
        <Icon name="chevron" />
      </button>
      <OverlayPresence>
        {open && (
          <DecisionRequestDrawer
            eventId={reference.eventId}
            load={load}
            copyOriginal={copyRequest}
            onClose={() => setOpen(false)}
          />
        )}
      </OverlayPresence>
    </>
  );
}
