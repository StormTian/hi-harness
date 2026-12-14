import type { DesktopAnalyticsFactory } from '@hi-harness/contracts';
import { createMixpanelAnalytics } from '@hi-harness/observability-mixpanel';

// Vite and both native transports use the same distribution endpoint.
declare const __HH_DESKTOP_ANALYTICS_ENDPOINT__: string;

export const createDesktopAnalytics: DesktopAnalyticsFactory = (context) =>
  createMixpanelAnalytics(context, {
    token: 'cbca1c235156ad65cb571dd9e78d7c42',
    endpoint: __HH_DESKTOP_ANALYTICS_ENDPOINT__,
  });
