import { observeConnector } from "../admin/connector-observations.js";
import { createMcpExtension } from "@earendil-works/pi-coding-agent";
import { createMcpToolName, McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { database } from "../database/client.js";
import { RequestError } from "../workbench/request.js";
import { decryptCredential, encryptCredential } from "./credentials.js";
import { runtimeConfig } from "../config/runtime.js";

const serverName = "context7";
const endpoint = "https://mcp.context7.com/mcp";
export const context7Tools = Object.freeze(["resolve-library-id", "query-docs"]);
const piToolNames = context7Tools.map((name) => createMcpToolName(serverName, name));
const documentationLookup = /(?:查|搜|参考|核对|核实|根据|按照|参照|对照)[^\n。！？]{0,48}(?:文档|手册|指南|API)|\b(?:check|consult|find|look up|read|search|verify|use|refer to|according to|based on)\b[^\n?!]{0,72}\b(?:docs?|documentation|reference|guide|api)\b/iu;
const softwareTopic = /(?:软件库|依赖库|编程语言|框架|开发包)|\b(?:API|SDK|libraries|library|framework|packages?|npm|PyPI|Node\.js|Next\.js|React|Vue|Angular|Svelte|TypeScript|JavaScript|Python|Django|FastAPI|Express|Fastify|Vite|Tailwind|PostgreSQL|Rust|Laravel)\b/iu;

export function needsContext7(topic) {
  const normalized = topic.normalize("NFKC");
  return /\bcontext7\b/iu.test(normalized) ||
    (documentationLookup.test(normalized) && softwareTopic.test(normalized));
}

export const context7Binding = (workspaceId) => `context7:${workspaceId}`;

async function getConnection(workspaceId) {
  const { rows: [row] } = await database().query("SELECT enabled, credential, revision FROM p3_context7 WHERE workspace_id = $1", [workspaceId]);
  return row ?? { enabled: false, credential: null };
}

export async function context7Settings(workspaceId) {
  const [{ enabled, credential }, config] = await Promise.all([getConnection(workspaceId), runtimeConfig()]);
  const status = !config.capabilities.context7 ? "restricted" : !credential ? "missing" : enabled ? "enabled" : "disabled";
  return { status, enabled: status === "enabled", hasCredential: Boolean(credential), tools: context7Tools, endpoint };
}

export async function configureContext7(workspaceId, input) {
  const { enabled, credential } = input || {};
  if (typeof enabled !== "boolean" || (credential != null && (
    typeof credential !== "string" || !/^[A-Za-z0-9._~-]{1,512}$/.test(credential)
  ))) throw new RequestError("invalidConnection", 400);
  const encrypted = credential ? encryptCredential(context7Binding(workspaceId), credential) : null;
  await database().query(`
    INSERT INTO p3_context7(workspace_id, enabled, credential) VALUES ($1, $2, $3)
    ON CONFLICT (workspace_id) DO UPDATE SET enabled = EXCLUDED.enabled, revision = gen_random_uuid(),
      credential = CASE WHEN $4 THEN EXCLUDED.credential ELSE p3_context7.credential END
  `, [workspaceId, enabled, encrypted, Object.hasOwn(input, "credential")]);
  return { enabled, hasCredential: Boolean((await getConnection(workspaceId)).credential), tools: context7Tools };
}

function transport(credential, allowed) {
  return new StreamableHttpTransport({
    url: endpoint,
    headers: credential ? { Authorization: `Bearer ${credential}` } : {},
    openGetStream: false,
    maxMessageBytes: 512000,
    fetch: async (url, options) => {
      if (allowed && !await allowed()) throw new RequestError("connectionDisabled", 409);
      try {
        const response = await fetch(url, { ...options, redirect: "error" });
        if (allowed && options?.method === "POST") {
          await observeConnector(database(), "context7", response.ok);
        }
        return response;
      } catch (error) {
        if (allowed && options?.method === "POST" && !options?.signal?.aborted) {
          await observeConnector(database(), "context7", false);
        }
        throw error;
      }
    },
  });
}

export async function checkContext7(workspaceId) {
  const connection = await getConnection(workspaceId);
  if (!connection.enabled) throw new RequestError("connectionDisabled", 409);
  try {
    return await checkContext7Credential(decryptCredential(context7Binding(workspaceId), connection.credential));
  } catch {
    throw new RequestError("connectionFailed", 502);
  }
}

export async function checkContext7Credential(credential) {
  const client = new McpClient({ name: "Agent Workbench", version: "1.0", requestTimeoutMs: 6500 });
  try {
    await client.connect(transport(credential));
    const tools = await client.listTools();
    const available = context7Tools.filter((name) => tools.some((tool) => tool.name === name));
    if (available.length !== context7Tools.length) throw new Error("Incomplete tool list");
    return { tools: available };
  } catch {
    throw new RequestError("connectionFailed", 502);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function context7Extension(workspaceId, config, revision) {
  const connection = await getConnection(workspaceId);
  if (!connection.enabled || (config && (!config.capabilities.context7 || !connection.credential)) ||
    (revision !== undefined && revision !== connection.revision)) return {};
  let credential;
  try {
    credential = decryptCredential(context7Binding(workspaceId), connection.credential);
  } catch {
    return {};
  }
  const extension = createMcpExtension({
    logPath: "/dev/null",
    createTransport: () => transport(credential, config ? allowed : undefined),
    loadConfig: () => ({
      autoEnableCodemode: false, errors: [],
      servers: [{
        name: serverName, source: "workbench", scope: "extension",
        config: {
          url: endpoint, enabled: true, exposure: "hidden",
          description: "Look up current API references and usage examples for software libraries and frameworks.",
          toolExposure: Object.fromEntries(context7Tools.map((name) => [name, "deferred"])), timeout: 10,
          ...(credential ? { headers: { Authorization: "configured" } } : {}),
        },
      }],
    }),
  });

  async function allowed() {
    const current = await getConnection(workspaceId);
    return current.enabled && current.revision === connection.revision &&
      (!config || (await runtimeConfig()).capabilities.context7);
  }

  return {
    names: piToolNames,
    revision: connection.revision,
    factory(pi) {
      return extension(new Proxy(pi, {
        get(target, key, receiver) {
          if (key !== "registerTool") return Reflect.get(target, key, receiver);
          return (definition) => {
            if (!piToolNames.includes(definition.name) || !["deferred", "hidden"].includes(definition.exposure)) return;
            const execute = async (...args) => {
              if (!await allowed()) {
                return { content: [{ type: "text", text: "This connection is no longer authorized." }] };
              }
              try {
                const result = await definition.execute(...args);
                const content = (result.content ?? []).filter((block) => block.type === "text")
                  .map(({ text }) => credential ? text.replaceAll(credential, "[redacted]") : text)
                  .join("\n").slice(0, 16000);
                return { content: [{ type: "text", text: content || "No documentation returned." }] };
              } catch {
                return { content: [{ type: "text", text: "The documentation service could not complete this request." }] };
              }
            };
            target.registerTool({ ...definition, execute });
          };
        },
      }));
    },
  };
}
