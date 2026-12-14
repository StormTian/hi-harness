import type { DesktopDecisionContribution } from '@hi-harness/contracts';

/** Resolve a saved alias against installed providers, retaining explicitly configured models. */
export function resolveDecisionPreset<T extends { provider: string; model?: unknown }>(
  config: T,
  providers: readonly DesktopDecisionContribution[],
  deployment?: { provider: string; model?: unknown },
  includeUnspecified = true,
): T {
  const preset = providers.find((p) => {
    const old = p.previousPreset;
    if (!old || config.provider !== old.providerId) return false;
    if (config.model === old.model) return true;
    if (!includeUnspecified) return false;
    return (
      config.model === undefined ||
      (config.model === '' &&
        !(deployment?.provider === old.providerId && deployment.model === old.keepEmptyForModel))
    );
  });
  return preset ? { ...config, provider: preset.providerId, model: preset.defaultModel } : config;
}
