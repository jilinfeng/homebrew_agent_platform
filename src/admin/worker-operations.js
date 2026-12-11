import { randomUUID } from "node:crypto";
import { closeChatSandbox } from "../capabilities/chat-sandbox.js";
import { database, transaction } from "../database/client.js";

async function reclaimSandbox() {
  return transaction(database(), async (client) => {
    const { rows: [action] } = await client.query("SELECT * FROM workbench_scope.ops_host_action()");
    if (!action) return;
    await client.query("SELECT set_config('workbench.workspace',$1,true)", [action.workspace_id]);
    let success = false;
    try {
      await closeChatSandbox(client, action.run_id);
      success = true;
    } catch (error) {
      console.error("Sandbox reclamation deferred", action.run_id, error.code || error.message);
    }
    await client.query("SELECT workbench_scope.ops_finish_host_action($1,$2)", [action.id, success]);
  });
}

export async function startWorkerOperations() {
  const id = randomUUID();
  const heartbeat = (stopped = false) => database().query("SELECT workbench_scope.ops_worker_heartbeat($1,$2)", [id, stopped]);
  await heartbeat();
  let beat;
  let reclaiming;
  const timer = setInterval(() => {
    beat ??= heartbeat().catch((error) => console.error("Worker heartbeat failed", error.code || error.name))
      .finally(() => { beat = undefined; });
  }, 10000);
  const reclaimer = setInterval(() => {
    reclaiming ??= reclaimSandbox().catch((error) => console.error("Sandbox reclamation failed", error.code || error.name))
      .finally(() => { reclaiming = undefined; });
  }, 2000);
  return async () => {
    clearInterval(timer);
    clearInterval(reclaimer);
    await Promise.all([beat, reclaiming]);
    await heartbeat(true).catch((error) => console.error("Worker shutdown heartbeat failed", error.code || error.name));
  };
}
