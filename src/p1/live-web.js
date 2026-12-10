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
