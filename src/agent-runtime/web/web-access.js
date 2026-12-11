import { mkdir, writeFile } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";
import { join } from "node:path";
import Type from "typebox";

export const webToolNames = ["web_search", "fetch_content"];

const config = {
  provider: "deepseek",
  deepseekBaseUrl: "https://api.deepseek.com",
  webSearch: { allowedProviders: ["deepseek"] },
  toolActivation: "eager",
  tools: { fetchContent: { enabled: false }, sourceCheck: { enabled: false }, getSearchContent: { enabled: false } },
  githubClone: { enabled: false },
  githubPrIssue: { enabled: false },
  youtube: { enabled: false },
};

const nonPublic = new BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
]) nonPublic.addSubnet(prefix, bits);
nonPublic.addSubnet("2001:db8::", 32, "ipv6");
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

async function publicUrl(value) {
  const target = new URL(value);
  if (!["https:", "http:"].includes(target.protocol) || target.username || target.password) {
    throw new Error("fetch_content requires an HTTP(S) URL without credentials");
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  if (!hostname.includes(".") && !hostname.includes(":")) {
    throw new Error("fetch_content requires a public web address");
  }
  const addresses = await lookup(hostname, { all: true });
  if (addresses.length === 0 || addresses.some(({ address, family }) => family === 4
    ? nonPublic.check(address)
    : !globalIPv6.check(address, "ipv6") || nonPublic.check(address, "ipv6"))) {
    throw new Error("fetch_content requires a public web address");
  }
  return target.href;
}

export async function fetchDeepSeekPage(url, signal, key = process.env.DEEPSEEK_API_KEY?.trim()) {
  if (!key) throw new Error("Missing DEEPSEEK_API_KEY");
  const target = await publicUrl(url);
  const timeout = AbortSignal.timeout(30000);
  const response = await fetch(`${config.deepseekBaseUrl}/v1/tools/fetch`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ url: target }),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`DeepSeek Fetch returned HTTP ${response.status}`);
  }
  const page = await response.json();
  if (typeof page?.content !== "string" || !page.content.trim()) {
    throw new Error("DeepSeek Fetch returned no Markdown");
  }
  return {
    url: target,
    title: typeof page.title === "string" ? page.title.replaceAll(key, "[redacted]") : target,
    content: page.content.trim().replaceAll(key, "[redacted]").slice(0, 30000),
  };
}

export function scopedDeepSeekWebExtension(key, authorize) {
  return (pi) => {
    pi.registerTool({
      name: "web_search", label: "DeepSeek Search", description: "Search public pages and return sources.",
      parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
      async execute(_id, { query }, signal) {
        await authorize?.();
        const timeout = AbortSignal.timeout(30000);
        const response = await fetch(`${config.deepseekBaseUrl}/v1/tools/search`, {
          method: "POST", redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({ query, count: 3 }),
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`DeepSeek Search returned HTTP ${response.status}`);
        }
        const body = await response.json();
        if (!Array.isArray(body?.results)) throw new Error("DeepSeek Search returned invalid results");
        const results = [];
        for (const entry of body.results.slice(0, 3)) {
          if (typeof entry?.url !== "string" || entry.url.length > 4096 || entry.url.includes(key)) continue;
          const target = URL.parse(entry.url);
          if (!target || !["http:", "https:"].includes(target.protocol) || target.username || target.password) continue;
          const text = (value, limit) => typeof value === "string" ? value.replaceAll(key, "[redacted]").slice(0, limit) : "";
          results.push({ url: target.href, title: text(entry.title, 180), snippet: text(entry.summary ?? entry.snippet, 600) });
        }
        return { content: [{ type: "text", text: JSON.stringify(results) }], structuredContent: { queries: [{ query, results }] } };
      },
    });
    pi.registerTool({
      name: "fetch_content", label: "DeepSeek Fetch", description: "Read a public webpage as Markdown.",
      parameters: Type.Object({ url: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }),
      async execute(_id, { url }, signal) {
        await authorize?.();
        const page = await fetchDeepSeekPage(url, signal, key);
        return { content: [{ type: "text", text: page.content }], structuredContent: { urls: [page] } };
      },
    });
  };
}

export async function loadDeepSeekWebExtension(runDir) {
  const key = process.env.DEEPSEEK_API_KEY?.trim();
  if (!key) throw new Error("Missing DEEPSEEK_API_KEY");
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

  return (pi) => {
    extension({
      ...pi,
      registerCommand() {},
      registerShortcut() {},
      registerTool(tool) {
        if (tool.name !== "web_search") return;
        const description = "Search public web pages using DeepSeek. Returns sources with URLs.";
        pi.registerTool({
          ...tool,
          description,
          promptSnippet: description,
          parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
          execute(callId, { query }, signal, update, context) {
            return tool.execute(callId, { query, provider: "deepseek", numResults: 3, includeContent: false, workflow: "none" }, signal, update, context);
          },
        });
      },
    });

    // pi-web-access 0.48 tries the source directly before its hosted fetch provider.
    // Keep Search in the extension and call the official Fetch API for this tool.
    pi.registerTool({
      name: "fetch_content",
      label: "DeepSeek Fetch",
      description: "Read a public webpage as Markdown using DeepSeek Fetch.",
      parameters: Type.Object({ url: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }),
      async execute(_callId, { url }, signal) {
        const page = await fetchDeepSeekPage(url, signal);
        return {
          content: [{ type: "text", text: page.content }],
          structuredContent: { urls: [page] },
          details: { provider: "deepseek", url: page.url },
        };
      },
    });
  };
}
