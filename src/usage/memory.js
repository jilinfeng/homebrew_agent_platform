import { getCurrentTools, normalizeContext } from "@earendil-works/pi-ai";

export function activeTools(context) {
  return getCurrentTools(normalizeContext({ messages: [], ...context }).messages);
}

// Counts are attributable context, not additional billing. Providers report
// tokens for the whole request only. Estimate text separately from reservations.
const memoryTool = (name) => ["memory_search","memory_read","memory_edit"].includes(name);

export function measureMemory(context, injected = "", guidance = "") {
  const tools = activeTools(context).filter((t) => memoryTool(t.name));
  const messages = context.messages ?? [];
  const results = messages.filter((m) => m.role === "toolResult" && memoryTool(m.toolName));
  if (!tools.length && !results.length && !injected && !guidance) return;
  const last = messages.findLastIndex((m) => m.role !== "toolResult");
  const followup = messages.slice(last + 1).some((m) => memoryTool(m.toolName));
  const parts = [injected, guidance, tools.length ? JSON.stringify(tools) : "", results.length ? JSON.stringify(results) : ""];
  // Rough planning estimate only. Never used for admission or settlement.
  const estimate = parts.reduce((sum, part) => {
    const ascii = part.match(/[\x00-\x7f]/g)?.length ?? 0;
    return sum + Math.ceil(ascii / 4) + part.length - ascii;
  }, 0);
  return [...parts.map((s) => Buffer.byteLength(s)), followup, estimate];
}
