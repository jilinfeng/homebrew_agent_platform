import { resolve } from "node:path";
import { loadDeepSeekWebExtension, webToolNames } from "../web-access.js";

let tools;

export async function liveWebTools() {
  if (!process.env.DEEPSEEK_API_KEY?.trim()) return { extensionFactories: [], extensionTools: [] };
  tools ??= loadDeepSeekWebExtension(resolve(process.env.P1_DATA_DIR || ".p1-data", "worker-config"))
    .catch((error) => {
      tools = undefined;
      throw error;
    });
  return { extensionFactories: [await tools], extensionTools: webToolNames };
}

export function sourceURL(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const target = new URL(value);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) return null;
    return target.href;
  } catch {
    return null;
  }
}

export function readWebSources(fetched, event) {
  if (event.type !== "tool_execution_end" || event.toolName !== "fetch_content" || event.isError) return;
  for (const page of event.result.structuredContent?.urls ?? []) {
    const url = sourceURL(page.url);
    if (url && page.content?.trim()) {
      fetched.set(url, { url, title: String(page.title || url).replace(/[\r\n]/g, " ").slice(0, 180) });
    }
  }
}

export function webSourcesMarkdown(fetched, heading = "已阅读的来源") {
  const links = [...fetched.values()].slice(0, 10).map(({ title, url }) => {
    const escaped = title.replace(/[\\[\]<>*_`]/g, "\\$&");
    return `- [${escaped}](<${url}>)`;
  });
  return `\n\n## ${heading}\n\n${links.join("\n")}\n`;
}
