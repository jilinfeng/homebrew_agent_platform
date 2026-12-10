import { PgBoss } from "pg-boss";
import { database } from "../p1/database.js";

export const runQueue = "workbench-briefing-run";
export const triggerQueue = "workbench-briefing-trigger";

export function queueConnection(connection) {
  return { db: { executeSql: (text, values) => connection.query(text, values) } };
}

export function automationBoss({ migrate = false, worker = false } = {}) {
  const boss = new PgBoss({
    ...queueConnection(database()),
    schema: "pgboss",
    migrate,
    schedule: worker,
    supervise: worker,
    superviseIntervalSeconds: 10,
    cronMonitorIntervalSeconds: 5,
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
  } finally {
    await boss.stop();
  }
}
