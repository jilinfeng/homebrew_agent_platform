import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { database, rawDatabase, transaction, withDatabaseScope } from "../database/client.js";
import { requireModel, runtimeConfig } from "../config/runtime.js";
import { modelBinding } from "../agent-runtime/model-credentials.js";
import { modelProfile } from "../agent-runtime/pi-session.js";
import { decryptCredential } from "./credentials.js";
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

async function ready(client, project, version) {
  const { rows } = await client.query(`SELECT q.run_id,r.prompt,r.session_id,r.created_at,
    q.queued <= now()-interval '24 hours' AS aged
    FROM memory_pending q JOIN p1_runs r ON r.id=q.run_id JOIN p1_sessions s ON s.id=r.session_id
    WHERE q.project_id IS NOT DISTINCT FROM $1 AND q.consent=$2 AND q.due<=now()
      AND r.status='completed' AND NOT s.temporary AND s.project_id IS NOT DISTINCT FROM $1
      AND greatest(s.last_finished,s.updated_at)<=now()-interval '30 minutes'
      AND NOT EXISTS (SELECT FROM p1_runs active WHERE active.session_id=s.id AND active.status IN ('running','queued'))
      AND NOT EXISTS (SELECT FROM p2_runs a WHERE a.execution_id=r.id)
    ORDER BY q.candidate,q.queued,q.run_id LIMIT 96`, [project, version]);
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
  const topic = blocks.get(memoryTopic(project, item.title));
  return (scope && created <= scope.cutoff) || (topic && (topic.permanent || !item.explicit || created <= topic.cutoff));
}

async function organize({ workspace, project }, signal) {
  const db = database();
  // Rotate only scopes we actually visit, including idle or uncorroborated ones.
  await db.query(`UPDATE memory_pending SET checked_at=clock_timestamp()
    WHERE project_id IS NOT DISTINCT FROM $1 AND due<=now()`, [project]);
  const { version, organizer: model } = await memorySettings(workspace);
  if (!await consent(db, workspace, project, version)) return;
  const rows = await ready(db, project, version);
  if (!rows.length) return;
  const notes = await listMemories(workspace, project);
  const blocked = await barriers(db);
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
        candidate(r.prompt, project)?.content !== entry.content)) return false;
      const limits = await barriers(client);
      if (source.rows.some((r) => forbidden(limits, project, entry, r.created_at))) return false;
      const topic = memoryTopic(project, entry.title);
      if (current.some((m) => m.id !== entry.id && (memoryTopic(project, m.title) === topic || m.content === entry.content))) return false;
    });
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
  const profile = modelProfile(model, process.env, "off");
  const batch = entries.slice(0, 5);
  let body = extractionBody(model, profile.id, batch);
  while (batch.length && Buffer.byteLength(body) > 6000) {
    batch.pop();
    body = extractionBody(model, profile.id, batch);
  }
  if (!batch.length) return;
  const ticket = randomUUID();
  const permit = await transaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,421809))", [workspace]);
    if (!await consent(client, workspace, project, version)) return;
    const current = await ready(client, project, version);
    const limits = await barriers(client);
    if (batch.some((entry) => !current.some((r) => r.run_id === entry.run &&
        candidate(r.prompt, project)?.text === entry.text && !forbidden(limits, project, entry, r.created_at)))) return;
    const { rows: [key] } = await client.query(`SELECT ciphertext,revision FROM p5_model_credentials
      WHERE workspace_id=$1 AND model=$2 AND enabled AND ciphertext IS NOT NULL`, [workspace, model]);
    if (!key) return;
    const apiKey = decryptCredential(modelBinding(workspace, model), key.ciphertext);
    signal.throwIfAborted();
    const { rows: [{ result }] } = await client.query("SELECT workbench_scope.memory_admit($1,$2,$3) result",
      [project, model, ticket]);
    if (result !== "ok") {
      await client.query(`UPDATE memory_pending SET due=now()+interval '15 minutes'+random()*interval '60 seconds'
        WHERE run_id=ANY($1)`, [batch.flatMap((m) => m.runs)]);
      return { result };
    }
    await discard(client, batch.flatMap((m) => m.runs));
    return { result, apiKey, revision: key.revision };
  });
  if (permit?.result !== "ok") return permit?.result;
  let tokens = null;
  let success = false;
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
    const keep = selectedEvidence(data.choices[0].message.content, batch);
    for (const entry of keep) await apply(entry, permit.revision);
    success = true;
    return "sent";
  } finally {
    await db.query("SELECT workbench_scope.memory_settle($1,$2,$3)", [ticket, tokens, success]);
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
