import { PgBoss } from "pg-boss";
import { rawDatabase } from "../workbench/database.js";

export const runQueue = "workbench-briefing-run";
export const triggerQueue = "workbench-briefing-trigger";

export function queueConnection(connection) {
  return { db: { executeSql: (text, values) => connection.query(text, values) } };
}

export function automationBoss({ migrate = false, worker = false } = {}) {
  const boss = new PgBoss({
    ...queueConnection(rawDatabase()),
    schema: "pgboss",
    migrate,
    schedule: false,
    supervise: worker,
    registerInstance: worker,
    // Index maintenance uses the migration role. Workers keep queue polling and recovery privileges.
    reindex: false,
    superviseIntervalSeconds: 10,
  });
  boss.on("error", (error) => console.error("Automation queue error", error.code || error.name));
  return boss;
}

let client;
export function automationQueue() {
  client ??= automationBoss().start().catch((error) => {
    client = undefined;
    throw error;
  });
  return client;
}

export async function migrateAutomationQueue() {
  const boss = automationBoss({ migrate: true });
  await boss.start();
  try {
    await boss.createQueue(triggerQueue, { retryLimit: 3, retryDelay: 2 });
    await boss.createQueue(runQueue, {
      retryLimit: 3, retryDelay: 3, expireInSeconds: 240, heartbeatSeconds: 20,
    });
    // Remove schedules from older releases that used pg-boss's one-minute catch-up window.
    for (const { key } of await boss.getSchedules(triggerQueue)) {
      await boss.unschedule(triggerQueue, key);
    }
  } finally {
    await boss.stop();
  }
}
