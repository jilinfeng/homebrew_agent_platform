import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { database, rawDatabase, transaction, withDatabaseScope } from "../database/client.js";
import { requireModel, runtimeConfig } from "../config/runtime.js";
import { modelBinding } from "../agent-runtime/model-credentials.js";
import { modelProfile } from "../agent-runtime/pi-session.js";
import { decryptCredential } from "./credentials.js";
import { conflictingTopics, semanticActions, semanticGroups, semanticRequest, topicTitle } from "./memory-semantic.js";
import { candidate, extractionBody, selectedEvidence } from "./memory-extraction.js";
import { maintainScope, listMemories, memoryTopic, saveLearnedMemory } from "./memory.js";
import { memorySettings, organizerModel } from "./memory-settings.js";

async function consent(client, workspace, project, version) {
  const settings = await memorySettings(workspace, client);
  if (!settings.automatic || settings.version !== version || settings.excluded.includes(project)) return false;
  const config = await runtimeConfig(client);
  requireModel(config, settings.organizer);
  return config.tools.memory_edit !== 2;
}

async function ready(client, project, version, ids = null) {
  const { rows } = await client.query(`SELECT q.run_id,q.awaiting,r.prompt,r.session_id,r.created_at,
    q.queued <= now()-interval '24 hours' AS aged
    FROM memory_pending q JOIN p1_runs r ON r.id=q.run_id JOIN p1_sessions s ON s.id=r.session_id
    WHERE q.project_id IS NOT DISTINCT FROM $1 AND q.consent=$2 AND q.due<=now() AND ($3::uuid[] IS NULL OR q.run_id=ANY($3))
      AND r.status='completed' AND NOT s.temporary AND s.project_id IS NOT DISTINCT FROM $1
      AND greatest(s.last_finished,s.updated_at)<=now()-interval '30 minutes'
      AND NOT EXISTS (SELECT FROM p1_runs active WHERE active.session_id=s.id AND active.status IN ('running','queued'))
      AND NOT EXISTS (SELECT FROM p2_runs a WHERE a.execution_id=r.id)
    ORDER BY q.awaiting,q.candidate,q.queued,q.run_id LIMIT 256`, [project, version, ids]);
  return rows;
}

function discard(client, ids) {
  return client.query("DELETE FROM memory_pending WHERE run_id=ANY($1)", [ids]);
}

async function barriers(client) {
  const { rows } = await client.query("SELECT topic,cutoff,permanent FROM memory_blocks");
  return new Map(rows.map((row) => [row.topic, row]));
}

function forbidden(blocks, project, item, created) {
  const scope = blocks.get(memoryTopic(project, ""));
  const topic = blocks.get(memoryTopic(project, topicTitle(item)));
  return (scope && created <= scope.cutoff) || (topic && (topic.permanent || !item.explicit || created <= topic.cutoff));
}

async function prepareBasic(db, project, rows, notes, blocked, apply, model, profile) {
  const skip = [];
  const groups = new Map();
  for (const row of rows) {
    const item = candidate(row.prompt, project);
    const topic = item && memoryTopic(project, item.title);
    const matches = item ? notes.filter((m) => memoryTopic(project, m.title) === topic) : [];
    const old = matches[0];
    if (!item || forbidden(blocked, project, item, row.created_at) || matches.length > 1 ||
        (old && (!old.sourceRun || old.locked || old.stage === "archived" || old.expired)) ||
        (!old && notes.some((m) => m.content === item.content))) {
      skip.push(row.run_id);
      continue;
    }
    const group = groups.get(topic) ?? [];
    group.push({ ...item, id: old?.id, revision: old?.revision, same: old?.content === item.content,
      run: row.run_id, session: row.session_id, aged: row.aged });
    groups.set(topic, group);
  }
  const entries = [];
  const sessions = new Set();
  for (const group of groups.values()) {
    // No last-writer-wins for conflicting user statements.
    if (new Set(group.map((m) => m.content)).size > 1) {
      skip.push(...group.map((m) => m.run));
      continue;
    }
    const entry = group.find((m) => m.explicit) ?? group[0];
    entry.explicitRuns = group.filter((m) => m.explicit).map((m) => m.run);
    entry.runs = group.map((m) => m.run);
    if (entry.same) {
      // Already validated content needs no inference to record a new supporting session.
      await apply(entry);
      skip.push(...entry.runs);
      continue;
    }
    if (entry.id && !entry.explicit) {
      skip.push(...entry.runs);
      continue;
    }
    if (!entry.explicit) {
      await db.query("UPDATE memory_pending SET candidate=true WHERE run_id=ANY($1) AND NOT candidate", [entry.runs]);
      if (new Set(group.map((m) => m.session)).size < 2) {
        // Repetitions in one session must not crowd out new signals.
        skip.push(...entry.runs.slice(1));
        continue;
      }
    }
    if (sessions.size >= 6 && !sessions.has(entry.session)) continue;
    sessions.add(entry.session);
    entries.push(entry);
  }
  if (skip.length) await discard(db, skip);
  const signals = entries.reduce((count, entry) => count + entry.runs.length, 0);
  if (!entries.length || (!entries.some((e) => e.explicit || e.aged) && signals < 4)) return;
  entries.sort((a, b) => Number(b.explicit) - Number(a.explicit));
  // Keep a single response sufficient to cover the entire batch.
  const batch = entries.slice(0, 5);
  let body = extractionBody(model, profile.id, batch);
  while (batch.length && Buffer.byteLength(body) > 6000) {
    batch.pop();
    body = extractionBody(model, profile.id, batch);
  }
  if (!batch.length) return;
  return { batch, body };
}

async function prepareSemantic(db, project, rows, notes, blocked, apply, model, profile) {
  const entries = [];
  const retained = new Set();
  const items = semanticGroups(rows, project).filter((item) => {
    item.sources = item.sources.filter((r) => !forbidden(blocked, project, item, r.created_at));
    return item.sources.length;
  });
  const conflicts = conflictingTopics(items);
  for (const item of items) {
    // Include exact repeats in conflict detection before reinforcing anything.
    if (conflicts.has(topicTitle(item).normalize("NFKC").trim().toLowerCase())) continue;
    const sessions = new Map();
    for (const source of item.sources) {
      const prior = sessions.get(source.session_id);
      if (!prior || prior.created_at > source.created_at) sessions.set(source.session_id, source);
    }
    item.sources = [...sessions.values()];
    item.runs = item.sources.map((r) => r.run_id);
    const exact = notes.find((m) => m.content === item.content);
    if (exact) {
      if (exact.sourceRun && !exact.locked && !exact.expired && exact.stage !== "archived") {
        await apply({ ...item, title: exact.title, kind: exact.kind, id: exact.id, revision: exact.revision,
          explicitRuns: item.explicit ? item.runs : [] });
      }
      continue;
    }
    entries.push(item);
    for (const id of item.runs) retained.add(id);
  }
  const skip = rows.filter((r) => !retained.has(r.run_id));
  if (skip.length) await discard(db, skip.map((r) => r.run_id));
  if (!entries.length || !entries.some((m) => m.sources.some((r) => !r.awaiting))) return;
  const weak = entries.filter((m) => !m.explicit).flatMap((m) => m.runs);
  if (weak.length) await db.query("UPDATE memory_pending SET candidate=true WHERE run_id=ANY($1) AND NOT candidate", [weak]);
  if (!entries.some((m) => m.explicit) && !entries.some((m) => m.sources.some((r) => r.aged)) && retained.size < 4) return;
  if (!entries.some((m) => m.explicit) && new Set(entries.flatMap((m) => m.sources.map((r) => r.session_id))).size < 2) return;
  const eligible = notes.filter((m) => !blocked.get(memoryTopic(project, m.title))?.permanent);
  // Do not keep spending a batch on older singletons when no new signal fits.
  const first = entries.findIndex((m) => m.sources.some((r) => !r.awaiting));
  entries.unshift(...entries.splice(first, 1));
  return semanticRequest(model, profile.id, entries, eligible, process.env.MEMORY_EXPAND_BATCH === "1");
}

async function organize({ workspace, project }, signal) {
  const db = database();
  // Rotate only scopes we actually visit, including idle or uncorroborated ones.
  await db.query(`UPDATE memory_pending SET checked_at=clock_timestamp()
    WHERE run_id IN (SELECT run_id FROM memory_pending WHERE project_id IS NOT DISTINCT FROM $1
      AND due<=now() ORDER BY queued LIMIT 1)`, [project]);
  const { version, organizer: model, semantic } = await memorySettings(workspace);
  if (!await consent(db, workspace, project, version)) return;
  const rows = await ready(db, project, version);
  if (!rows.length) return;
  const notes = await listMemories(workspace, project);
  const blocked = await barriers(db);
  async function apply(entry, revision) {
    return saveLearnedMemory(workspace, { ...entry, projectId: project }, async (client, current) => {
      signal.throwIfAborted();
      if (!await consent(client, workspace, project, version)) return false;
      const source = await client.query(`SELECT r.id,r.prompt,r.created_at FROM p1_runs r JOIN p1_sessions s ON s.id=r.session_id
        JOIN p5_model_credentials k ON k.workspace_id=r.workspace_id AND k.enabled AND k.model=$3
        WHERE r.id=ANY($1) AND s.project_id IS NOT DISTINCT FROM $2 AND r.status='completed'
          AND NOT s.temporary AND NOT r.cancel_requested AND ($4::uuid IS NULL OR k.revision=$4)`,
      [entry.runs, project, model, revision ?? null]);
      if (source.rows.length !== entry.runs.length || source.rows.some((r) =>
        entry.sources ? !entry.sources.some((v) => v.run_id === r.id && v.prompt === r.prompt) :
          candidate(r.prompt, project)?.content !== entry.content)) return false;
      const limits = await barriers(client);
      if (source.rows.some((r) => forbidden(limits, project, entry, r.created_at))) return false;
      const topic = memoryTopic(project, entry.title);
      if (current.some((m) => m.id !== entry.id && (memoryTopic(project, m.title) === topic || m.content === entry.content))) return false;
    });
  }
  const profile = modelProfile(model, process.env, "off");
  const plan = semantic
    ? await prepareSemantic(db, project, rows, notes, blocked, apply, model, profile)
    : await prepareBasic(db, project, rows, notes, blocked, apply, model, profile);
  if (!plan) return;
  const { batch, body, expanded = false } = plan;
  const ids = batch.flatMap((m) => m.runs);
  const ticket = randomUUID();
  const permit = await transaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,421809))", [workspace]);
    if (!await consent(client, workspace, project, version)) return;
    const current = await ready(client, project, version, ids);
    const limits = await barriers(client);
    if (semantic) {
      // Recheck all outgoing references under the same lock as edits and clears.
      if (batch.some((m) => m.sources.some((src) => !current.some((r) =>
        r.run_id === src.run_id && r.prompt === src.prompt && !forbidden(limits, project, m, r.created_at))))) return;
      const active = await client.query(`SELECT id,revision FROM p3_memories
        WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND stage<>'archived'
        AND (deadline IS NULL OR deadline>now())`, [workspace,project]);
      if (plan.catalog.some(({note}) => !active.rows.some((r) => r.id === note.id && r.revision === note.revision) ||
          limits.get(memoryTopic(project, note.title))?.permanent)) return;
    } else if (batch.some((entry) => !current.some((r) => r.run_id === entry.run &&
        candidate(r.prompt, project)?.text === entry.text && !forbidden(limits, project, entry, r.created_at)))) return;
    const { rows: [key] } = await client.query(`SELECT ciphertext,revision FROM p5_model_credentials
      WHERE workspace_id=$1 AND model=$2 AND enabled AND ciphertext IS NOT NULL`, [workspace, model]);
    if (!key) return;
    const apiKey = decryptCredential(modelBinding(workspace, model), key.ciphertext);
    signal.throwIfAborted();
    const { rows: [{ result }] } = await client.query("SELECT workbench_scope.memory_admit($1,$2,$3,$4,$5) result",
      [project, model, ticket, expanded, process.env.MEMORY_ISOLATED_MODELS === "1"]);
    if (result !== "ok") {
      await client.query(`UPDATE memory_pending SET due=now()+interval '15 minutes'+random()*interval '60 seconds'
        WHERE run_id=ANY($1)`, [ids]);
      return { result };
    }
    // A crash or unknown response must never cause a resend. Only validated
    // singleton signals are reactivated to await a different conversation.
    if (semantic) await client.query("UPDATE memory_pending SET due=now()+interval '31 days' WHERE run_id=ANY($1)", [ids]);
    else await discard(client, ids);
    return { result, apiKey, revision: key.revision };
  });
  if (permit?.result !== "ok") return permit?.result;
  let tokens = null;
  let success = false;
  const waiting = [];
  const diagnostics = {};
  try {
    const response = await fetch(profile.baseUrl.replace(/\/$/, "") + "/chat/completions", {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
      headers: { Authorization: "Bearer " + permit.apiKey, "Content-Type": "application/json" }, body,
    });
    if (!response.ok) throw new Error("Organizer unavailable");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65536) throw new Error("Organizer response too large");
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (Number.isSafeInteger(data.usage?.total_tokens) && data.usage.total_tokens > 0) tokens = data.usage.total_tokens;
    const keep = semantic ? semanticActions(data.choices[0], plan, diagnostics) : selectedEvidence(data.choices[0].message.content, batch);
    for (const entry of keep) {
      if (semantic && !entry.id && !entry.explicit && new Set(entry.sources.map((r) => r.session_id)).size < 2) {
        waiting.push(entry.runs[0]);
      } else {
        try {
          await apply(entry, permit.revision);
        } catch (error) {
          // Each write owns a transaction. A concurrently edited or removed
          // target must not cancel unrelated validated entries.
          if (!semantic || !["memoryConflict", "notFound"].includes(error.message)) throw error;
          console.warn("Skipped stale memory target");
        }
      }
    }
    if (diagnostics.skipped) console.info("Skipped unverified memory actions", diagnostics.skipped);
    if (diagnostics.rejected) console.warn("Rejected invalid memory actions", diagnostics.rejected);
    success = true;
    return "sent";
  } finally {
    await db.query("SELECT workbench_scope.memory_settle($1,$2,$3)", [ticket, tokens, success]);
    if (semantic) await transaction(db, async (client) => {
      const retry = success ? waiting : [];
      await discard(client, ids.filter((id) => !retry.includes(id)));
      if (retry.length) await client.query("UPDATE memory_pending SET awaiting=true,candidate=true,due=now() WHERE run_id=ANY($1)", [retry]);
    });
  }
}

export async function checkMemories(signal) {
  if (!organizerModel() || signal.aborted) return;
  const lock = await rawDatabase().connect();
  const lost = new AbortController();
  const disconnected = () => lost.abort();
  lock.on("error", disconnected);
  let held = false;
  try {
    held = (await lock.query("SELECT pg_try_advisory_lock(421816,0) held")).rows[0].held;
    if (!held) return;
    const { rows } = await lock.query("SELECT * FROM workbench_scope.memory_due()");
    for (const scope of rows) {
      if (signal.aborted || lost.signal.aborted) return;
      try {
        const result = await withDatabaseScope({ workspaceId: scope.workspace },
          () => organize(scope, AbortSignal.any([signal, lost.signal])));
        if (["global", "busy", "sent"].includes(result)) return result;
      } catch {
        console.warn("Memory batch skipped");
      }
    }
  } finally {
    if (held && !lost.signal.aborted) await lock.query("SELECT pg_advisory_unlock(421816,0)").catch(disconnected);
    lock.removeListener("error", disconnected);
    lock.release(lost.signal.aborted);
  }
}

export async function maintainMemories(signal) {
  const { rows } = await rawDatabase().query("SELECT * FROM workbench_scope.memory_maintenance()");
  for (const {workspace, project} of rows) {
    if (signal.aborted) break;
    await withDatabaseScope({ workspaceId: workspace }, () => maintainScope(workspace, project))
      .catch(() => console.warn("Memory maintenance deferred"));
  }
}

export async function runOrganizer(signal) {
  let nextSweep = 0;
  while (!signal.aborted) {
    if (Date.now() >= nextSweep) {
      await maintainMemories(signal).catch(() => console.warn("Memory maintenance unavailable"));
      nextSweep = Date.now() + 3600000;
    }
    await delay(300000, undefined, { signal }).catch(() => {});
    await checkMemories(signal).catch(() => console.warn("Memory check unavailable"));
  }
}
