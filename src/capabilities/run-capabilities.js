import { createToolSearchExtension } from "@earendil-works/pi-coding-agent";
import { context7Extension, needsContext7 } from "./mcp.js";
import { attachmentTools, selectSkill } from "./skills.js";

export async function runCapabilities(workspaceId, topic, versionId, config, snapshot) {
  const [skill, mcp] = await Promise.all([
    snapshot && !snapshot.skillVersion ? undefined : selectSkill(workspaceId, topic, snapshot?.skillVersion ?? versionId, config),
    needsContext7(topic) && (!config || config.capabilities.context7) && (!snapshot || snapshot.context7Credential)
      ? context7Extension(workspaceId, config, snapshot?.context7Credential) : {},
  ]);
  const tools = attachmentTools(workspaceId, skill, config);
  return {
    skill, tools,
    extensions: mcp.factory ? [createToolSearchExtension(), mcp.factory] : [],
    extensionTools: mcp.factory ? ["tool_search"] : [],
    mcpNames: mcp.names ?? [],
    context7Credential: mcp.revision,
  };
}

export function checkRunTools(session, required, deferred) {
  const active = new Set(session.getActiveToolNames());
  const allowed = new Set([...required, ...deferred]);
  if (active.size !== required.length || required.some((name) => !active.has(name)) ||
      session.getCallableToolNames().some((name) => !allowed.has(name))) {
    throw new Error("Unexpected tool set in workbench session");
  }
}
