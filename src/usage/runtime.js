import { measureMemory } from "./memory.js";
import { observeConnector } from "../admin/connector-observations.js";
import { recordResourceDenial, storageAndSandboxErrors } from "../resources/limits.js";
import { createHash, randomUUID } from "node:crypto";
import { lazyStream } from "@earendil-works/pi-ai";
import { transaction } from "../database/client.js";
import { RequestError } from "../workbench/request.js";

export function usageOperation(...parts) {
  const value = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

export function toolOperation(manager, name, callId) {
  const turn = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  return usageOperation(turn?.id, name, callId);
}

export function recoverRunUsage(client, kind, runId) {
  return client.query("SELECT workbench_scope.recover_usage($1,$2)", [kind, runId]);
}

export function tokenEstimate(value, model) {
  let imageTokens = 0;
  const metadata = JSON.stringify(value, (_key, item) => {
    if (item?.type !== "image" || typeof item.data !== "string" || typeof item.mimeType !== "string") return item;
    // DeepSeek Flash bills at most 1024 tokens per image, independent of Base64 size.
    if (model.input.includes("image")) imageTokens += 1024;
    return { type: item.type, mimeType: item.mimeType };
  });
  return Buffer.byteLength(metadata, "utf8") + imageTokens;
}

export function createUsageMeter(client, kind, run) {
  let blocked;

  function check() {
    if (blocked) throw blocked;
  }

  async function reserve(metric, operation, name, estimated = 0, maxOutput = 0) {
    check();
    try {
      const { rows: [{ reservation }] } = await client.query("SELECT workbench_scope.reserve_usage($1,$2,$3,$4,$5,$6,$7,$8) AS reservation",
        [kind, run.id, operation, metric, run.script_id ? null : run.model, name, estimated, maxOutput]);
      if (reservation.error) throw new RequestError(reservation.error, reservation.error.endsWith("Exceeded") ? 429 : 409);
      return reservation;
    } catch (error) {
      blocked ||= error instanceof RequestError ? error : new RequestError("usageUnavailable", 503);
      throw blocked;
    }
  }

  async function start(connection, ticket) {
    check();
    const { rows: [{ started }] } = await connection.query("SELECT workbench_scope.start_usage($1,$2,$3) AS started", [ticket.id, kind, run.id]);
    if (!started) throw new RequestError("stopped", 409);
  }

  async function settle(ticket, outcome, observed = null, estimated = null, memory) {
    try {
      if (memory) {
        await client.query("SELECT workbench_scope.settle_with_memory($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [ticket.id, observed, estimated, outcome, ...memory]);
        return;
      }
      await client.query("SELECT workbench_scope.settle_usage($1,$2,$3,$4)", [ticket.id, observed, estimated, outcome]);
    } catch {
      blocked ||= new RequestError("usageUnavailable", 503);
      throw blocked;
    }
  }

  async function tool(name, operation, execute, { beforeStart, signal } = {}) {
    signal?.throwIfAborted();
    const ticket = await reserve("tool", operation, name);
    let outcome = "failed";
    try {
      signal?.throwIfAborted();
      if (beforeStart) await transaction(client, async (connection) => {
        await beforeStart(connection);
        await start(connection, ticket);
      });
      else await start(client, ticket);
      const result = await execute();
      if (!result?.isError) outcome = "completed";
      return result;
    } catch (error) {
      if (storageAndSandboxErrors.includes(error.message)) await recordResourceDenial(client, kind, run.id, error.message);
      throw error;
    } finally {
      await settle(ticket, outcome);
    }
  }

  function wrapTool(definition, manager) {
    return { ...definition, execute(callId, args, signal, ...rest) {
      return tool(definition.name, toolOperation(manager(), definition.name, callId),
        () => definition.execute(callId, args, signal, ...rest), { signal });
    } };
  }

  function modelStream(stream, model, context, options, authorize, prepareContext) {
    return lazyStream(model, async () => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      let memory;
      if (prepareContext) context = await prepareContext(context, model, (prompt, guidance, prepared = context) => {
        memory = measureMemory(prepared, prompt, guidance);
      });
      const inputEstimate = tokenEstimate(context, model);
      const ticket = await reserve("model", randomUUID(), null, inputEstimate, options?.maxTokens ?? model.maxTokens);
      return (async function* () {
        let terminal = false;
        let started = false;
        try {
          const source = stream(model, context, {
            ...options,
            maxTokens: ticket.maxTokens,
            async transformHeaders(headers) {
              const transformed = await options?.transformHeaders?.(headers) ?? headers;
              await authorize?.();
              signal?.throwIfAborted();
              if (!started) await start(client, ticket);
              started = true;
              return transformed;
            },
          });
          for await (const event of source) {
            if (event.type === "done" || event.type === "error") {
              const message = event.type === "done" ? event.message : event.error;
              const count = message.usage?.totalTokens;
              const observed = Number.isSafeInteger(count) && count > 0 ? count : null;
              const estimated = observed === null && event.type === "done" ? inputEstimate + tokenEstimate(message.content, model) : null;
              await settle(ticket, event.type === "done" ? "completed" : started ? "unknown" : "failed", observed, estimated, memory);
              terminal = true;
              if (started && !signal?.aborted) await observeConnector(client, run.model, event.type === "done");
            }
            yield event;
          }
        } finally {
          if (!terminal) await settle(ticket, started ? "unknown" : "failed", null, null, memory);
        }
      })();
    }, undefined, options?.signal);
  }

  return { tool, wrapTool, modelStream, check, get failure() { return blocked; } };
}
