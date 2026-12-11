import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Type from "typebox";
import { loadDeepSeekWebExtension, webToolNames } from "../src/agent-runtime/web/web-access.js";
import { createWorker, modelProfile } from "../src/agent-runtime/pi-session.js";

const toolName = "get_smoke_marker";
const toolPrompt = `Call ${toolName} exactly once, then reply with the marker returned by the tool.`;
const deepseekToolPrompt = `Before using any tool, determine whether 13³ + 14³ + 15³ is divisible by seven. Call ${toolName} exactly once only if it is, then reply with the marker returned by the tool.`;
const compactionPrompt = [
  "Reply only with OK after reading this synthetic padding.",
  "alpha beta gamma delta ".repeat(1350),
].join("\n");

async function prompt(session, text, timeoutMs, observeEvent) {
  let lastMessage;
  const unsubscribe = session.subscribe((event) => {
    observeEvent(event);
    if (event.type === "message_end" && event.message.role === "assistant") {
      lastMessage = event.message;
    }
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void session.abort().catch(() => {});
  }, timeoutMs);
  try {
    await session.prompt(text);
    await session.waitForIdle();
    assert(!timedOut, "Model prompt timed out");
    assert(lastMessage, "No assistant response");
    assert.equal(lastMessage.stopReason, "stop", lastMessage.errorMessage || "Model did not finish normally");
    return lastMessage.content.filter((part) => part.type === "text").map((part) => part.text).join("");
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}

export async function runModelSmoke({ profile, runDir, timeoutMs = 120000 }) {
  const deepseek = profile.provider === "deepseek";
  let lastMarker;
  const tool = {
    name: toolName,
    label: "Get smoke marker",
    description: "Return the random read-only marker for this smoke test.",
    parameters: Type.Object({}),
    async execute() {
      lastMarker = `p0-${randomBytes(8).toString("hex")}`;
      return { content: [{ type: "text", text: lastMarker }], details: {} };
    },
  };
  const requests = [];
  const smokeProfile = deepseek ? { ...profile, thinkingLevel: "high" } : profile;
  const worker = await createWorker({ profile: smokeProfile, runDir, tools: [tool], observeRequest: (request) => requests.push(request) });
  const events = { toolDeltas: 0, completedTools: 0, compactions: 0 };

  function observeEvent(event) {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_delta") {
      events.toolDeltas += 1;
    }
    if (event.type === "tool_execution_end" && event.toolName === toolName && !event.isError) {
      events.completedTools += 1;
    }
    if (event.type === "compaction_end") {
      if (event.reason === "threshold" && event.result) events.compactions += 1;
      if (event.errorMessage) events.compactionError = event.errorMessage;
    }
  }

  async function verifyTool(session) {
    assert.deepEqual(session.getActiveToolNames(), [toolName]);
    const { toolDeltas, completedTools } = events;
    const requestStart = requests.length;
    const text = await prompt(session, deepseek ? deepseekToolPrompt : toolPrompt, timeoutMs, observeEvent);
    assert(events.toolDeltas > toolDeltas, "No streamed tool-call delta");
    assert.equal(events.completedTools, completedTools + 1, "Expected exactly one successful tool execution");
    assert(lastMarker && text.includes(lastMarker), "Model response did not contain the tool result");
    const followups = requests.slice(requestStart).filter((request) => request.followsTool && request.hasTools);
    assert(followups.length, "No provider follow-up request with tool output");
    if (deepseek) {
      assert(followups.every((request) => request.thinkingEnabled), "DeepSeek thinking mode was not enabled");
      assert(followups.every((request) => request.hasReasoning), "DeepSeek follow-up omitted reasoning_content");
    }
    if (profile.provider === "zai") {
      assert(followups.every((request) => request.toolStream), "GLM follow-up omitted tool_stream");
    }
  }

  const first = await worker.openSession();
  let sessionFile;
  try {
    await verifyTool(first.session);
    await prompt(first.session, compactionPrompt, timeoutMs, observeEvent);
    assert(events.compactions > 0, events.compactionError || "Automatic threshold compaction did not finish");
    sessionFile = first.manager.getSessionFile();
  } finally {
    first.session.dispose();
  }

  const entries = (await readFile(sessionFile, "utf8")).trimEnd().split("\n").map(JSON.parse);
  assert(entries.some((entry) => entry.type === "compaction"), "No compaction entry persisted in JSONL");
  const reopened = await worker.openSession(sessionFile);
  try {
    assert.equal(reopened.manager.getSessionId(), first.manager.getSessionId());
    await verifyTool(reopened.session);
  } finally {
    reopened.session.dispose();
  }
  return {
    model: worker.model.id,
    endpoint: worker.model.baseUrl,
    toolDeltas: events.toolDeltas,
    completedTools: events.completedTools,
    automaticCompactions: events.compactions,
    reasoningReplay: deepseek ? true : undefined,
    sessionReopened: true,
    sessionFile,
  };
}

export async function runWebSmoke({ profile, runDir, timeoutMs = 120000 }) {
  const extension = await loadDeepSeekWebExtension(runDir);
  const worker = await createWorker({
    profile,
    runDir,
    extensionFactories: [extension],
    extensionTools: webToolNames,
  });
  const { session, manager } = await worker.openSession();

  async function useTool(name, args) {
    session.setActiveToolsByName([name]);
    const calls = [];
    await prompt(session, `Call ${name} exactly once with ${JSON.stringify(args)}, then reply with OK.`, timeoutMs, (event) => {
      if (event.type === "tool_execution_end") calls.push(event);
    });
    assert.deepEqual(calls.map((call) => call.toolName), [name], `Expected exactly one ${name} call`);
    const [call] = calls;
    assert(!call.isError, call.result?.details?.error || `${name} failed`);
    return call.result.structuredContent;
  }

  try {
    const allowed = [...webToolNames].sort();
    assert.deepEqual(session.getActiveToolNames().sort(), allowed);
    assert.deepEqual(session.getCallableToolNames().sort(), allowed);

    const search = await useTool("web_search", { query: "DeepSeek Search and Fetch official API documentation" });
    const query = search?.queries?.[0];
    assert.deepEqual(query?.providers ?? [query?.provider], ["deepseek"]);
    const sources = query.results;
    const source = sources.find(({ url }) => url.startsWith("https://api-docs.deepseek.com/")) ?? sources[0];
    assert(source && /^https?:\/\//.test(source.url), "Search did not return a source URL");

    const fetch = await useTool("fetch_content", { url: source.url });
    const page = fetch?.urls?.[0];
    assert.equal(page?.url, source.url, "Fetch did not return the selected search URL");
    assert(!page.error && page.content?.trim(), page.error || "Fetch did not return Markdown");
    assert(!source.snippet?.includes(page.content.trim()), "Fetch returned only text already present in the search snippet");
    return {
      model: worker.model.id,
      tools: webToolNames,
      provider: "deepseek",
      source: { title: source.title, url: source.url },
      markdownChars: page.content.length,
      sessionFile: manager.getSessionFile(),
    };
  } finally {
    session.dispose();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let profile;
  try {
    const mode = process.argv[2];
    const web = mode === "web";
    profile = modelProfile(web ? process.argv[3] ?? "deepseek" : mode);
    if (!profile.apiKey) throw new Error(`Missing ${profile.keyName}`);
    const outputDir = process.env.P0_OUTPUT_DIR || join(import.meta.dirname, "..", ".p0-runs");
    await mkdir(outputDir, { recursive: true, mode: 0o700 });
    const runDir = await mkdtemp(join(outputDir, `${mode}-`));
    const result = await (web ? runWebSmoke : runModelSmoke)({ profile, runDir });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    for (const key of [profile?.apiKey, process.env.DEEPSEEK_API_KEY]) {
      if (key && key !== "local") message = message.replaceAll(key, "[redacted]");
    }
    console.error(message);
    process.exitCode = 1;
  }
}
