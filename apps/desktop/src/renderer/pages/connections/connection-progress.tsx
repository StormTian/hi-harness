import { FeedbackToast } from '../../ui/result-toast.js';
import type { ReactNode } from 'react';
import type { ChannelPresentation } from '@hi-harness/contracts';
import { Icon, type IconName } from '../../ui/components.js';
import { LoadingSpinner } from '../../ui/loading.js';

export function ConnectionState({
  app,
  title,
  description,
  tone,
  percent,
  icon = 'apps',
  compact = false,
  children,
}: {
  app?: ChannelPresentation;
  title: string;
  description?: string;
  tone?: 'busy' | 'success' | 'error' | 'cancelled';
  percent?: number | undefined;
  icon?: IconName;
  compact?: boolean;
  children?: ReactNode;
}) {
  return (
    <section className={'connection-state' + (compact ? ' compact' : '')} data-tone={tone}>
      <div className="connection-state-mark" aria-hidden="true">
        {app?.logo ? <img src={app.logo} alt="" /> : <Icon name={icon} />}
        {tone && (
          <span className="connection-state-badge">
            {tone === 'busy' ? (
              <LoadingSpinner />
            ) : (
              <Icon
                name={
                  tone === 'success' ? 'check' : tone === 'cancelled' ? 'close' : 'shield-alert'
                }
              />
            )}
          </span>
        )}
      </div>
      <div className="connection-state-copy" role="status">
        {tone === 'error' && (
          <FeedbackToast tone="danger" description={description ?? undefined}>
            {title}
          </FeedbackToast>
        )}
        <h2>{title}</h2>
        {description && tone !== 'error' && <p>{description}</p>}
      </div>
      {percent !== undefined && <progress value={percent} max={100} aria-label={title} />}
      {children && <div className="connection-state-actions">{children}</div>}
    </section>
  );
}
