import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const output = process.argv[2];
const maxBytes = 256 * 1024;
const pathPattern = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,119}$/;

async function readOutput({ path, name }) {
  if (typeof path !== "string" || !pathPattern.test(path) || typeof name !== "string" || name.length > 120) {
    throw new Error("Invalid artifact path or name");
  }
  const file = await open(join(output, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > maxBytes) throw new Error("Invalid artifact file");
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== info.size) throw new Error("Artifact changed during publication");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
    return { name, content };
  } finally {
    await file.close();
  }
}

const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const request = JSON.parse(line);
  if (request.jsonrpc !== "2.0" || request.id == null) continue;
  const response = { jsonrpc: "2.0", id: request.id };
  if (request.method === "initialize") {
    response.result = {
      protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "sandbox-artifacts", version: "1" },
    };
  } else if (request.method === "tools/list") {
    response.result = { tools: [{
      name: "publish_artifact",
      description: "Read a completed file from this run's output directory.",
      inputSchema: {
        type: "object", properties: { path: { type: "string" }, name: { type: "string" } }, required: ["path", "name"],
      },
    }] };
  } else if (request.method === "tools/call" && request.params?.name === "publish_artifact") {
    try {
      const file = await readOutput(request.params.arguments);
      response.result = { content: [{ type: "text", text: "Artifact staged" }], structuredContent: file };
    } catch {
      response.result = { isError: true, content: [{ type: "text", text: "Unable to read artifact from the run output directory" }] };
    }
  } else {
    response.error = { code: -32601, message: "Method not found" };
  }
  process.stdout.write(JSON.stringify(response) + "\n");
}
