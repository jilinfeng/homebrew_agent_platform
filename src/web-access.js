import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Type from "typebox";

export const webToolNames = ["web_search", "fetch_content"];

const config = {
  provider: "deepseek",
  deepseekBaseUrl: "https://api.deepseek.com",
  webSearch: { allowedProviders: ["deepseek"] },
  fetchRouting: { providers: ["deepseek"], allowRemoteHostedProviders: true },
  fetch: { defaultMode: "readable", allowedModes: ["readable"] },
  toolActivation: "eager",
  tools: { sourceCheck: { enabled: false }, getSearchContent: { enabled: false } },
  githubClone: { enabled: false },
  githubPrIssue: { enabled: false },
  youtube: { enabled: false },
};

const toolInputs = {
  web_search: {
    description: "Search public web pages using DeepSeek. Returns sources with URLs.",
    parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
    providerArgs: ({ query }) => ({ query, provider: "deepseek", numResults: 3, includeContent: false, workflow: "none" }),
  },
  fetch_content: {
    description: "Read a public webpage as Markdown using DeepSeek Fetch.",
    parameters: Type.Object({ url: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }),
    providerArgs: ({ url }) => {
      const target = new URL(url);
      if (!["https:", "http:"].includes(target.protocol) || target.username || target.password) {
        throw new Error("fetch_content requires an HTTP(S) URL without credentials");
      }
      return { url: target.href, mode: "readable" };
    },
  },
};

export async function loadDeepSeekWebExtension(runDir) {
  if (!process.env.DEEPSEEK_API_KEY?.trim()) throw new Error("Missing DEEPSEEK_API_KEY");
  if (process.env.DEEPSEEK_BASE_URL && process.env.DEEPSEEK_BASE_URL !== config.deepseekBaseUrl) {
    throw new Error("Web smoke requires the official DeepSeek API endpoint");
  }

  // The pinned extension resolves and caches its config directory on import.
  // Each P0 web smoke runs in its own process and owns this directory.
  const configDir = join(runDir, "web-plugin");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await writeFile(join(configDir, "web-search.json"), JSON.stringify(config, null, 2), { mode: 0o600 });
  process.env.PI_CODING_AGENT_DIR = configDir;
  const { default: extension } = await import("pi-web-access/dist/index.js");

  return (pi) => extension({
    ...pi,
    registerCommand() {},
    registerShortcut() {},
    registerTool(tool) {
      if (!webToolNames.includes(tool.name)) return;
      const { description, parameters, providerArgs } = toolInputs[tool.name];
      pi.registerTool({
        ...tool,
        description,
        promptSnippet: description,
        parameters,
        execute(callId, args, signal, update, context) {
          return tool.execute(callId, providerArgs(args), signal, update, context);
        },
      });
    },
  });
}
