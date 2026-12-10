export function collectTurnUsage() {
  const totals = { input: 0, output: 0, totalTokens: 0, cacheRead: 0, reasoning: 0 };
  let cacheReported = false;
  let cacheComplete = true;
  let missingUsage = false;

  return {
    observe(raw) {
      const cached = raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cached_tokens;
      cacheReported ||= Number.isSafeInteger(cached) && cached >= 0;
    },
    add(usage) {
      const reported = cacheReported;
      cacheReported = false;
      if (!usage?.totalTokens) {
        missingUsage = true;
        return;
      }
      // Pi's input count excludes cache reads and writes. Both are part of the prompt.
      const input = usage.input + usage.cacheRead + usage.cacheWrite;
      totals.input += input;
      totals.output += usage.output;
      totals.totalTokens += usage.totalTokens;
      totals.cacheRead += usage.cacheRead;
      totals.reasoning += usage.reasoning || 0;
      cacheComplete &&= !input || reported || usage.cacheRead > 0;
    },
    finish(durationMs) {
      if (!totals.totalTokens) return { durationMs };
      return {
        ...totals,
        cacheRead: cacheComplete && !missingUsage ? totals.cacheRead : null,
        partial: missingUsage,
        durationMs,
      };
    },
  };
}
