# @hi-harness/observability-mixpanel

hi harness selects this browser plugin at build time through [its desktop adapter](../../../distributions/public/src/desktop-analytics.ts). The plugin owns the SDK, wire event names, property allowlists and anonymous device persistence. It runs in the renderer before login and needs no Runtime account or plugin catalog entry.

`createMixpanelAnalytics(context, { token, endpoint })` loads the SDK core and returns the three [desktop analytics callbacks](../../../packages/contracts/src/desktop-analytics.ts). The build supplies the same validated HTTPS endpoint to the SDK and native WebViews. Automatic tracking, session recording, remote settings and IP geolocation are disabled. Only approved event fields and SDK delivery metadata leave the renderer.

The desktop owns launch deduplication and visible page transitions. It passes semantic page names and query categories, keeping raw messages, view keys and account details local. See [event definitions and local verification](../../../docs/developers/source-dev.md#desktop-analytics).
