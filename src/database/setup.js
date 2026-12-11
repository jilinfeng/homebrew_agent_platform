import { getMigrations } from "better-auth/db/migration";
import { readFile } from "node:fs/promises";
import { createAuth } from "../workbench/auth.js";
import { database, transaction } from "./client.js";
import { migrateLegacyReports } from "../automations/reports.js";
import { migrateAutomationQueue } from "../automations/queue.js";
import { importModelCredential } from "../agent-runtime/model-credentials.js";

// Keep the stored IDs and execution order independent of the SQL file paths.
const migrations = [
  ["schema.sql", "./migrations/workbench.sql"],
  ["preview.sql", "./migrations/chat-preview.sql"],
  ["../p2/schema.sql", "./migrations/automations.sql"],
  ["../p2/cron-cursor.sql", "./migrations/cron-cursor.sql"],
  ["../p3/schema.sql", "./migrations/capabilities.sql"],
  ["artifacts.sql", "./migrations/artifacts.sql"],
  ["automation-artifacts.sql", "./migrations/automation-artifacts.sql"],
];
const scopeMigrationVersion = "../p5/schema.sql";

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

async function applyMigration(client, version, file) {
  const schema = await readFile(new URL(file, import.meta.url), "utf8");
  await transaction(client, async (connection) => {
    await connection.query(schema);
    await connection.query("INSERT INTO p1_schema_migrations(version) VALUES ($1)", [version]);
  });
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
      await migrateLegacyReports(client);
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
  } else if (process.argv[2] === "create-account") {
    const email = process.argv[3];
    if (!email) throw new Error("Pass the account email and provide the password on stdin");
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
    await createAuth({ provisioning: true }).api.signUpEmail({
      body: { email, password, name: email.split("@")[0] },
    });
    console.log("Account created");
  } else {
    throw new Error("Use migrate, configure-roles, create-account or import-model-credential");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Workbench database setup failed");
  process.exitCode = 1;
} finally {
  await pool.end();
}
