const day = 86400000;

// Count only actual user statements, at most one vote per independent session.
// The first statement per session sets the time span, never a replay or a read.
export function lifecycle(kind, sources, prior = null) {
  const sessions = new Map();
  const ordered = [...sources].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  for (const row of ordered) {
    if (!sessions.has(row.session_id)) sessions.set(row.session_id, row);
  }
  const votes = [...sessions.values()];
  const last = votes.at(-1);
  if (!last) return null;
  const age = (row) => (last.created_at - row.created_at) / day;
  // Keep the first vote's timestamp even if the same session later makes it explicit.
  const retained = votes.slice(-100);
  const retainedSessions = new Set(retained.map((r) => r.session_id));
  // Bound repeated confirmations even when a single conversation is very long.
  const confirmations = ordered.filter((r) => r.explicit && retainedSessions.has(r.session_id)).slice(-100);
  const explicitEvidence = [...new Set([...retained.filter((r) => r.explicit), ...confirmations].map((r) => r.id))];
  const standing = explicitEvidence.length > 0;
  if (!prior && !standing && votes.filter((v) => age(v) <= 30).length < 2) return null;
  const recent = votes.filter((v) => age(v) <= 90);
  const promoted = kind === "preference" && recent.length >= 3 && age(recent[0]) >= 14;
  const long = standing || (prior?.stage === "long" && !prior.standing) || promoted;
  const supportedAt = last.created_at;
  return {
    stage: long ? "long" : "active", standing, supportedAt,
    deadline: long ? null : new Date(+supportedAt + (kind === "preference" ? 90 : 180) * day),
    evidence: [...new Set([...retained.map((r) => r.id), ...explicitEvidence])],
    explicitEvidence, sourceRun: last.id,
  };
}

export function capacityVictim(items, project) {
  const automatic = items.filter((m) => m.sourceRun && m.stage !== "archived");
  if (automatic.length < (project ? 100 : 40)) return undefined;
  return automatic.filter((m) => !m.locked && (m.expired || (m.stage === "active" && m.kind === "preference")))
    .sort((a, b) => Number(!!b.expired) - Number(!!a.expired) || a.supportedAt - b.supportedAt)[0] ?? null;
}
