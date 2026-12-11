import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { database } from "../database/client.js";
import { uuid } from "../workbench/request.js";
import { fixedCases, suiteVersion } from "./evaluation-suite.js";

const archiveNames = ["postgres.dump", "workspace-data.tar.gz", "artifact-data.tar.gz"];
const pool = database();

async function readJson(path) {
  if ((await stat(path)).size > 64 * 1024) throw new Error("Report exceeds 64 KiB");
  return JSON.parse(await readFile(path, "utf8"));
}

async function verifyBackup(directory) {
  const manifest = await readFile(join(directory, "SHA256SUMS"), "utf8");
  const found = new Map();
  for (const line of manifest.trim().split("\n")) {
    const match = /^([a-f0-9]{64}) +\*?(postgres\.dump|workspace-data\.tar\.gz|artifact-data\.tar\.gz)$/.exec(line);
    if (!match || found.has(match[2])) throw new Error("Invalid backup manifest");
    found.set(match[2], match[1]);
  }
  for (const name of archiveNames) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(join(directory, name))) hash.update(chunk);
    if (hash.digest("hex") !== found.get(name)) throw new Error(`No matching digest for ${name}`);
  }
  return { verified: true, archives: archiveNames.length };
}

async function restoreEvidence(path) {
  const proof = await readJson(path);
  if (!uuid.test(proof.backupId ?? "") ||
    !["database", "workspaceFiles", "artifacts", "accountIsolation"].every((key) => proof[key] === true)) {
    throw new Error("Incomplete restore evidence");
  }
  const { rowCount } = await pool.query("SELECT id FROM workbench_ops.evidence WHERE kind='backup' AND id=$1", [proof.backupId]);
  if (!rowCount) throw new Error("Referenced backup is not recorded");
  return { backupId: proof.backupId, verified: true };
}

async function evaluationEvidence(path) {
  const report = await readJson(path);
  if (report.version !== suiteVersion || !["stub-sandbox", "linux-sandbox"].includes(report.mode) ||
    !Array.isArray(report.cases) || report.cases.length !== Object.keys(fixedCases).length) {
    throw new Error("Invalid fixed regression report");
  }
  const byId = new Map(report.cases.map((entry) => [entry.id, entry]));
  const cases = Object.keys(fixedCases).map((id) => {
    const entry = byId.get(id);
    if (!entry || !["passed", "failed", "skipped", "pending"].includes(entry.status) ||
      (entry.runId != null && !uuid.test(entry.runId))) throw new Error("Invalid fixed regression case");
    return { id, status: entry.status, runId: entry.runId ?? null };
  });
  return { version: suiteVersion, mode: report.mode, cases };
}

try {
  const [kind, path] = process.argv.slice(2);
  const readers = { backup: verifyBackup, restore: restoreEvidence, evaluation: evaluationEvidence };
  if (!Object.hasOwn(readers, kind) || !path) throw new Error("Usage: node src/admin/evidence.js backup|restore|evaluation <path>");
  const report = await readers[kind](path);
  const { rows: [{ id }] } = await pool.query("INSERT INTO workbench_ops.evidence(kind,report) VALUES($1,$2) RETURNING id",
    [kind, JSON.stringify(report)]);
  console.log(id);
} finally {
  await pool.end();
}
