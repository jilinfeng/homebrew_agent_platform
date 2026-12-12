import { lifecycle } from "../capabilities/memory-lifecycle.js";
import { candidate } from "../capabilities/memory-extraction.js";
import { migrateMemories } from "../capabilities/memory-files.js";
import { getMigrations } from "better-auth/db/migration";
import { readFile } from "node:fs/promises";
import { createAuth } from "../workbench/auth.js";
import { createAdminAuth } from "../admin/auth.js";
import { database, transaction } from "./client.js";
import { migrateImageFiles } from "./migrate-image-files.js";
import { migrateAutomationQueue } from "../automations/queue.js";
import { importModelCredential } from "../agent-runtime/model-credentials.js";

// Keep the stored IDs and execution order independent of the SQL file paths.
const migrations = [
  ["schema.sql", "./migrations/workbench.sql"],
  ["../p2/schema.sql", "./migrations/automations.sql"],
  ["../p2/cron-cursor.sql", "./migrations/cron-cursor.sql"],
  ["../p3/schema.sql", "./migrations/capabilities.sql"],
  ["artifacts.sql", "./migrations/artifacts.sql"],
  ["automation-artifacts.sql", "./migrations/automation-artifacts.sql"],
];
const scopeMigrationVersion = "private-workspaces.sql";

const pool = database();

async function configureRuntimeRoles(client) {
  const roles = [
    ["workbench_web", process.env.WORKBENCH_WEB_DB_PASSWORD],
    ["workbench_worker", process.env.WORKBENCH_WORKER_DB_PASSWORD],
  ];
  const migrationPassword = process.env.DATABASE_URL
    ? decodeURIComponent(new URL(process.env.DATABASE_URL).password)
    : process.env.PGPASSWORD;
  if (roles.some(([, password]) => !password) ||
      new Set([...roles.map(([, password]) => password), migrationPassword]).size !== 3) {
    throw new Error("Set distinct WORKBENCH_WEB_DB_PASSWORD and WORKBENCH_WORKER_DB_PASSWORD");
  }
  await transaction(client, async (connection) => {
    for (const [role, password] of roles) {
      const { rowCount } = await connection.query("SELECT FROM pg_roles WHERE rolname = $1", [role]);
      if (!rowCount) await connection.query(`CREATE ROLE ${role} NOLOGIN`);
      const memberships = await connection.query(
        "SELECT FROM pg_auth_members WHERE member = $1::regrole", [role],
      );
      if (memberships.rowCount) throw new Error(`Database role ${role} must have no inherited or SET ROLE privileges`);
      const { rows: [{ statement }] } = await connection.query(
        "SELECT format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L', $1::text, $2::text) AS statement",
        [role, password],
      );
      try {
        await connection.query(statement);
      } catch (error) {
        throw new Error(`Unable to configure database role ${role} (${error.code ?? error.name})`);
      }
    }
  });
}

// Older organizers kept only a note-level flag, even after its explicit source was deleted.
async function migrateEvidence(db) {
  await db.query("ALTER TABLE p3_memories ADD COLUMN explicit_evidence uuid[] NOT NULL DEFAULT '{}'");
  const { rows } = await db.query("SELECT id,workspace_id,project_id,kind,evidence FROM p3_memories WHERE standing");
  for (const note of rows) {
    const { rows: sources } = await db.query(`SELECT id,created_at,session_id,prompt FROM p1_runs
      WHERE workspace_id=$1 AND id=ANY($2)`, [note.workspace_id, note.evidence]);
    for (const row of sources) row.explicit = candidate(row.prompt, note.project_id)?.explicit;
    const life = lifecycle(note.kind, sources, note);
    const insufficient = !life?.standing && new Set(sources.map((r) => r.session_id)).size < 2;
    await db.query(`UPDATE p3_memories SET explicit_evidence=$2,standing=$3,
      stage=CASE WHEN stage='archived' THEN stage ELSE $4 END,
      deadline=CASE WHEN stage='archived' THEN deadline WHEN $5 THEN now() ELSE $6 END
      WHERE id=$1`, [note.id, life?.explicitEvidence ?? [], life?.standing ?? false,
      life?.stage ?? "active", insufficient, life?.deadline ?? null]);
  }
}

async function applyMigration(client, version, file, prepare) {
  const schema = await readFile(new URL(file, import.meta.url), "utf8");
  try {
    await transaction(client, async (connection) => {
    await prepare?.(connection);
      await connection.query(schema);
      await connection.query("INSERT INTO p1_schema_migrations(version) VALUES ($1)", [version]);
    });
  } catch (error) {
    throw new Error(`Migration ${version} failed: ${error.message}`, { cause: error });
  }
}
try {
  if (process.argv[2] === "configure-roles") {
    const client = await pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(1100397)");
      await configureRuntimeRoles(client);
      console.log("Workbench database roles ready");
    } finally {
      client.release(true);
    }
  } else if (process.argv[2] === "migrate") {
    const client = await pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(1100397)");
      const { rows: [{ legacy }] } = await client.query(
        "SELECT to_regclass('public.p1_tenants') IS NOT NULL AS legacy",
      );
      if (legacy) throw new Error("This version requires a new database and empty workbench data volumes");
      await configureRuntimeRoles(client);
      const authMigrations = await getMigrations(createAuth().options);
      await authMigrations.runMigrations();
      await client.query("CREATE TABLE IF NOT EXISTS p1_schema_migrations (version text PRIMARY KEY)");
      const { rows } = await client.query("SELECT version FROM p1_schema_migrations");
      const applied = new Set(rows.map(({ version }) => version));
      for (const [version, file] of migrations) {
        if (applied.has(version)) continue;
        await applyMigration(client, version, file);
      }
      await migrateAutomationQueue();
      if (!applied.has(scopeMigrationVersion)) {
        await applyMigration(client, scopeMigrationVersion, "./migrations/workspace-isolation.sql");
      }
      if (!applied.has("chat-thinking.sql")) {
        await applyMigration(client, "chat-thinking.sql", "./migrations/chat-thinking.sql");
      }
      if (!applied.has("chat-sandbox.sql")) {
        await applyMigration(client, "chat-sandbox.sql", "./migrations/chat-sandbox.sql");
      }
      if (!applied.has("project-delivery.sql")) {
        await applyMigration(client, "project-delivery.sql", "./migrations/project-delivery.sql");
      }
      if (!applied.has("tool-approval.sql")) {
        await applyMigration(client, "tool-approval.sql", "./migrations/tool-approval.sql");
      }
      if (!applied.has("approval-resume.sql")) {
        await applyMigration(client, "approval-resume.sql", "./migrations/approval-resume.sql");
      }
      if (!applied.has("workbench-execution.sql")) {
        await applyMigration(client, "workbench-execution.sql", "./migrations/workbench-execution.sql");
      }
      const adminAuthMigrations = await getMigrations(createAdminAuth().options);
      await adminAuthMigrations.runMigrations();
      if (!applied.has("platform-admin.sql")) {
        await applyMigration(client, "platform-admin.sql", "./migrations/platform-admin.sql");
      }
      if (!applied.has("workbench-tool-policy.sql")) {
        await applyMigration(client, "workbench-tool-policy.sql", "./migrations/workbench-tool-policy.sql");
      }
      if (!applied.has("platform-configuration.sql")) {
        await applyMigration(client, "platform-configuration.sql", "./migrations/platform-configuration.sql");
      }
      if (!applied.has("usage-ledger.sql")) {
        await applyMigration(client, "usage-ledger.sql", "./migrations/usage-ledger.sql", (connection) =>
          connection.query("SELECT set_config('workbench.usage_timezone', $1, true)",
            [process.env.WORKBENCH_BUDGET_TIMEZONE || "Asia/Shanghai"]));
      }
      if (!applied.has("resource-quotas.sql")) {
        await applyMigration(client, "resource-quotas.sql", "./migrations/resource-quotas.sql");
      }
      if (!applied.has("notifications.sql")) {
        await applyMigration(client, "notifications.sql", "./migrations/notifications.sql");
      }
      if (!applied.has("operations-center.sql")) {
        await applyMigration(client, "operations-center.sql", "./migrations/operations-center.sql");
      }
      if (!applied.has("chat-approval-mode.sql")) {
        await applyMigration(client, "chat-approval-mode.sql", "./migrations/chat-approval-mode.sql");
      }
      if (!applied.has("project-root.sql")) {
        await applyMigration(client, "project-root.sql", "./migrations/project-root.sql");
      }
      if (!applied.has("chat-images.sql")) {
        await applyMigration(client, "chat-images.sql", "./migrations/chat-images.sql");
      }
      if (!applied.has("chat-image-files.sql")) {
        let migrated = 0;
        await applyMigration(client, "chat-image-files.sql", "./migrations/chat-image-files.sql", async (connection) => {
          migrated = await migrateImageFiles(connection);
        });
        if (migrated) {
          await client.query("VACUUM (FULL, ANALYZE) public.p1_chat_images");
          console.log(`Moved ${migrated} chat images to workspace storage`);
        }
      }
      if (!applied.has("memory-files.sql")) {
        await applyMigration(client, "memory-files.sql", "./migrations/memory-files.sql", migrateMemories);
      }
      if (!applied.has("memory-runtime.sql")) {
        await applyMigration(client, "memory-runtime.sql", "./migrations/memory-runtime.sql");
      }
      if (!applied.has("memory-organizer.sql")) {
        await applyMigration(client, "memory-organizer.sql", "./migrations/memory-organizer.sql");
      }
      if (!applied.has("memory-organizer-target.sql")) {
        await applyMigration(client, "memory-organizer-target.sql", "./migrations/memory-organizer-target.sql");
      }
      if (!applied.has("memory-lifecycle.sql")) {
        await applyMigration(client, "memory-lifecycle.sql", "./migrations/memory-lifecycle.sql");
      }
      if (!applied.has("memory-evidence.sql")) {
        await applyMigration(client, "memory-evidence.sql", "./migrations/memory-evidence.sql", migrateEvidence);
      }
      if (!applied.has("memory-semantic.sql")) {
        await applyMigration(client, "memory-semantic.sql", "./migrations/memory-semantic.sql");
      }
      // PgBoss keeps queue metadata separate from tenant data. Only Worker consumes jobs.
      await client.query(`
        GRANT USAGE ON SCHEMA pgboss TO workbench_web, workbench_worker;
        GRANT SELECT ON pgboss.version, pgboss.queue TO workbench_web;
        GRANT SELECT (id, start_after), INSERT ON pgboss.job_common TO workbench_web;
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO workbench_worker;
      `);
      console.log("Workbench database and automation queues ready");
    } finally {
      // End this dedicated connection to release the migration lock on both success and failure.
      client.release(true);
    }
  } else if (process.argv[2] === "import-model-credential") {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const credential = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
    await importModelCredential(pool, process.argv[3], process.argv[4], credential);
    console.log("Workspace model credential imported");
  } else if (["create-account", "create-admin"].includes(process.argv[2])) {
    const email = process.argv[3];
    if (!email) throw new Error("Pass the account email and provide the password on stdin");
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
    const admin = process.argv[2] === "create-admin";
    const auth = admin ? createAdminAuth : createAuth;
    await auth({ provisioning: true }).api.signUpEmail({
      body: { email, password, name: email.split("@")[0] },
    });
    console.log(admin ? "Administrator account created" : "Account created");
  } else {
    throw new Error("Use migrate, configure-roles, create-account, create-admin or import-model-credential");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Workbench database setup failed");
  process.exitCode = 1;
} finally {
  await pool.end();
}
