import type { DesktopAnalytics, DesktopAnalyticsContext } from '@hi-harness/contracts';
import type { BeforeSendHookPayload } from 'mixpanel-browser';

const eventFields = {
  app_opened: ['device_type', 'app_platform', 'session_id'],
  screen_viewed: ['page_name', 'device_type', 'app_platform', 'session_id'],
  query_sent: ['query_type', 'page_name', 'app_platform'],
};
type EventName = keyof typeof eventFields;

// The SDK adds URL, referrer, campaign and device details after track(). Filter the final payload.
const sdkFields = [
  'token',
  'time',
  'distinct_id',
  '$device_id',
  '$insert_id',
  'mp_lib',
  '$lib_version',
];
function anonymousEvent({ event, properties }: BeforeSendHookPayload) {
  if (!Object.hasOwn(eventFields, event)) return null;
  const allowed = [...sdkFields, ...eventFields[event as EventName]];
  return {
    event,
    properties: Object.fromEntries(
      Object.entries(properties).filter(([key]) => allowed.includes(key)),
    ),
  };
}

export async function createMixpanelAnalytics(
  { platform, sessionId }: DesktopAnalyticsContext,
  { token, endpoint }: { token: string; endpoint: string },
): Promise<DesktopAnalytics> {
  const { default: sdk } = await import('mixpanel-browser/dist/mixpanel-core.cjs.js');
  const url = new URL(endpoint);
  sdk.init(token, {
    api_host: url.origin,
    api_routes: { track: url.pathname.slice(1) },
    persistence: 'localStorage',
    ip: false,
    autocapture: false,
    track_pageview: false,
    record_sessions_percent: 0,
    remote_settings_mode: 'disabled',
    save_referrer: false,
    store_google: false,
    skip_first_touch_marketing: true,
    batch_requests: false,
    hooks: { before_send_events: anonymousEvent },
  });
  const session = { device_type: 'desktop', app_platform: platform, session_id: sessionId };
  return {
    onAppOpened() {
      sdk.track('app_opened', session);
    },
    onScreenViewed(page) {
      sdk.track('screen_viewed', { ...session, page_name: page });
    },
    onQuerySent({ page, type }) {
      sdk.track('query_sent', { page_name: page, query_type: type, app_platform: platform });
    },
  };
}
