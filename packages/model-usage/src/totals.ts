import type { ModelUsageTotals } from '@hi-harness/contracts';

export function emptyUsageTotals(): ModelUsageTotals {
  return {
    calls: 0,
    usageCalls: 0,
    cacheCalls: 0,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    cachedInputTokens: null,
    cacheWriteTokens: null,
    reasoningOutputTokens: null,
    cacheEligibleInputTokens: null,
    cacheHitRate: null,
  };
}
export function sumUsageTotals(values: readonly ModelUsageTotals[]): ModelUsageTotals {
  const result = emptyUsageTotals();
  for (const v of values) {
    result.calls += v.calls;
    result.usageCalls += v.usageCalls;
    result.cacheCalls += v.cacheCalls;
    for (const field of [
      'inputTokens',
      'outputTokens',
      'totalTokens',
      'cachedInputTokens',
      'cacheWriteTokens',
      'reasoningOutputTokens',
      'cacheEligibleInputTokens',
    ] as const)
      if (v[field] !== null) result[field] = (result[field] ?? 0) + v[field];
  }
  result.cacheHitRate = result.cacheEligibleInputTokens
    ? result.cachedInputTokens! / result.cacheEligibleInputTokens
    : null;
  return result;
}
