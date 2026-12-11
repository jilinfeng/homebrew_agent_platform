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

// Sum active execution segments; waiting for a human consumes no run time or tokens.
export function combineTurnUsage(previous, current) {
  if (!previous) return current;
  const durationMs = previous.durationMs + current.durationMs;
  if (!previous.totalTokens && !current.totalTokens) return { durationMs };
  const totals = { durationMs, partial: Boolean(previous.partial || current.partial) };
  for (const key of ["input", "output", "totalTokens", "reasoning"]) {
    totals[key] = (previous[key] ?? 0) + (current[key] ?? 0);
  }
  totals.cacheRead = previous.cacheRead === null || current.cacheRead === null ? null :
    (previous.cacheRead ?? 0) + (current.cacheRead ?? 0);
  return totals;
}
