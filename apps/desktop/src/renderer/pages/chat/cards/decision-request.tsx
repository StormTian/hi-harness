import { FeedbackToast } from '../../../ui/result-toast.js';
import { t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { useEffect, useState } from 'react';
import type { DecisionRequest } from '@hi-harness/contracts';
import { Drawer } from '../../../ui/components.js';

/** Tokenization only slices the original string; concatenation preserves every character. */
export function requestTokens(body: string): { text: string; kind: string }[] {
  const tokens: { text: string; kind: string }[] = [];
  const pattern =
    /"(?:\\[\s\S]|[^"\\])*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  let end = 0;
  for (const match of body.matchAll(pattern)) {
    if (match.index > end) tokens.push({ text: body.slice(end, match.index), kind: 'plain' });
    end = match.index + match[0].length;
    const kind = match[0].startsWith('"')
      ? /^\s*:/.test(body.slice(end))
        ? 'key'
        : 'string'
      : 'literal';
    tokens.push({ text: match[0], kind });
  }
  if (end < body.length) tokens.push({ text: body.slice(end), kind: 'plain' });
  return tokens;
}

export function RequestOriginal({ body }: { body: string }) {
  return (
    <pre className="request-original" tabIndex={0} aria-label={t('desktop.decisionRequest.body')}>
      <code>
        {requestTokens(body).map((token, index) => (
          <span className={`request-${token.kind}`} key={index}>
            {token.text}
          </span>
        ))}
      </code>
    </pre>
  );
}

type LoadState =
  | { status: 'loading' | 'error' }
  | { status: 'ready'; request: DecisionRequest | null };

export function DecisionRequestDrawer({
  eventId,
  load,
  copyOriginal,
  onClose,
}: {
  eventId: string;
  load(eventId: string): Promise<DecisionRequest | null>;
  copyOriginal(body: string): Promise<void>;
  onClose(): void;
}) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  useEffect(() => {
    let active = true;
    setState({ status: 'loading' });
    setCopyState('idle');
    void load(eventId).then(
      (request) => {
        if (active) setState({ status: 'ready', request });
      },
      () => {
        if (active) setState({ status: 'error' });
      },
    );
    return () => {
      active = false;
    };
  }, [eventId, load]);
  async function copy(body: string) {
    try {
      await copyOriginal(body);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
  }
  const request = state.status === 'ready' ? state.request : null;
  const bodies = request ? [request.body, ...(request.additionalBodies ?? [])] : [];
  const copyText =
    bodies.length === 1
      ? bodies[0]!
      : bodies
          .map(
            (body, index) =>
              `${t('desktop.decisionRequest.batch', { number: index + 1 })}\n${body}`,
          )
          .join('\n\n');
  return (
    <Drawer
      title={t('desktop.decisionRequest.title')}
      className="decision-request-drawer"
      onClose={onClose}
      actions={
        request && (
          <button className="request-copy" onClick={() => void copy(copyText)}>
            {copyState === 'copied'
              ? t('desktop.decisionRequest.copied')
              : t('desktop.decisionRequest.copyAll')}
          </button>
        )
      }
    >
      {state.status === 'loading' && (
        <p role="status">
          <LoadingLabel>{t('desktop.decisionRequest.loading')}</LoadingLabel>
        </p>
      )}
      {state.status === 'error' && (
        <FeedbackToast tone="danger">{t('desktop.decisionRequest.loadFailed')}</FeedbackToast>
      )}
      {state.status === 'ready' &&
        (state.request ? (
          <>
            {copyState === 'error' && (
              <FeedbackToast tone="danger">{t('desktop.decisionRequest.copyFailed')}</FeedbackToast>
            )}
            <div className="request-batches">
              {bodies.map((body, index) => (
                <section
                  className="request-batch"
                  key={index}
                  aria-label={t('desktop.decisionRequest.batch', { number: String(index + 1) })}
                >
                  <h3>{t('desktop.decisionRequest.batch', { number: index + 1 })}</h3>
                  <RequestOriginal body={body} />
                </section>
              ))}
            </div>
          </>
        ) : (
          <p>{t('desktop.decisionRequest.empty')}</p>
        ))}
    </Drawer>
  );
}
