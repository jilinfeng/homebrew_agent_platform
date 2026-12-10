import { getMigrations } from "better-auth/db/migration";
import { readFile } from "node:fs/promises";
import { createAuth } from "./auth.js";
import { database, transaction } from "./database.js";
import { migrateLegacyReports } from "../p2/reports.js";
import { migrateAutomationQueue } from "../p2/queue.js";

const pool = database();
try {
  if (process.argv[2] === "migrate") {
    const client = await pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(1100397)");
      const migrations = await getMigrations(createAuth().options);
      await migrations.runMigrations();
      await client.query("CREATE TABLE IF NOT EXISTS p1_schema_migrations (version text PRIMARY KEY)");
      const { rows } = await client.query("SELECT version FROM p1_schema_migrations");
      const applied = new Set(rows.map(({ version }) => version));
      for (const migration of ["schema.sql", "preview.sql", "../p2/schema.sql", "../p2/cron-cursor.sql", "../p3/schema.sql", "artifacts.sql", "automation-artifacts.sql"]) {
        if (applied.has(migration)) continue;
        const schema = await readFile(new URL(migration, import.meta.url), "utf8");
        await transaction(client, async (connection) => {
          await connection.query(schema);
          await connection.query("INSERT INTO p1_schema_migrations(version) VALUES ($1)", [migration]);
        });
      }
      await migrateLegacyReports(client);
      await migrateAutomationQueue();
      console.log("Workbench database and automation queues ready");
    } finally {
      // End this dedicated connection to release the migration lock on both success and failure.
      client.release(true);
    }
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
    throw new Error("Use migrate or create-account");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Workbench database setup failed");
  process.exitCode = 1;
} finally {
  await pool.end();
}
