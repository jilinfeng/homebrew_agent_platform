import { setTimeout as delay } from "node:timers/promises";
import { database } from "../database/client.js";

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => controller.abort());
const active = new Map();
const startedAt = Date.now();
const reminderMs = 30 * 60 * 1000;

function log(status, alert) {
  console.warn(JSON.stringify({ component: "workbench-operations", level: status === "resolved" ? "info" : "warn",
    at: new Date().toISOString(), status, ...alert }));
}

function alertsFor(health) {
  const alerts = [];
  if (!health.onlineWorkers && (health.staleWorkers.length || Date.now() - startedAt >= 60000)) {
    alerts.push({ code: "noOnlineWorker" });
  }
  for (const workerId of health.staleWorkers) alerts.push({ code: "workerHeartbeatMissing", workerId });
  if (health.oldestQueue?.seconds >= 300) {
    const { id, workspaceId, kind } = health.oldestQueue;
    alerts.push({ code: "queueWaitingTooLong", ...health.oldestQueue,
      adminPath: `/admin/runs?${new URLSearchParams({ run: id, workspace: workspaceId, kind })}` });
  }
  for (const { workspaceId, connector, failing } of health.connectors) {
    if (failing) {
      const tab = connector === "feishu" ? "notifications" : connector === "context7" ? "mcp" : "models";
      alerts.push({ code: "connectorFailures", workspaceId, connector,
        adminPath: `/admin/configuration?${new URLSearchParams({ workspace: workspaceId, tab })}` });
    }
  }
  return alerts;
}

const pool = database();
let nextPrune = 0;
try {
  do {
    let alerts;
    try {
      const { rows: [{ health }] } = await pool.query("SELECT workbench_scope.ops_health() AS health");
      alerts = alertsFor(health);
      if (Date.now() >= nextPrune) {
        await pool.query("SELECT workbench_scope.ops_prune()");
        nextPrune = Date.now() + 60 * 60 * 1000;
      }
    } catch (error) {
      const databaseAlert = { code: "healthQueryFailed", databaseCode: error.code ?? error.name };
      if (!active.has(databaseAlert.code)) {
        log("opened", databaseAlert);
        active.set(databaseAlert.code, { alert: databaseAlert, printedAt: Date.now() });
      }
    }
    if (alerts) {
      const current = new Set();
      for (const alert of alerts) {
        const key = [alert.code, alert.workerId, alert.id, alert.workspaceId, alert.connector].filter(Boolean).join("/");
        current.add(key);
        const previous = active.get(key);
        if (!previous || Date.now() - previous.printedAt >= reminderMs) {
          log(previous ? "reminder" : "opened", alert);
          active.set(key, { alert, printedAt: Date.now() });
        }
      }
      for (const [key, previous] of active) {
        if (current.has(key)) continue;
        log("resolved", previous.alert);
        active.delete(key);
      }
    }
    if (process.argv.includes("--once")) break;
    await delay(15000, undefined, { signal: controller.signal }).catch((error) => {
      if (!controller.signal.aborted) throw error;
    });
  } while (!controller.signal.aborted);
} finally {
  await pool.end();
}
