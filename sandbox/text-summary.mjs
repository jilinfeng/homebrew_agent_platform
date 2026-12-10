import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const text = await readFile("/input/text.txt", "utf8");
const lines = text ? text.replace(/\r\n|\r/g, "\n").replace(/\n$/, "").split("\n").length : 0;
const characters = Array.from(text).length;
const bytes = Buffer.byteLength(text);
const markdown = [
  "# 文本统计 / Text summary",
  "",
  `- 行数 / Lines: ${lines}`,
  `- 字符数 / Characters: ${characters}`,
  `- 字节数 / Bytes: ${bytes}`,
  "",
].join("\n");

const output = await mkdtemp(join(tmpdir(), "text-summary-"));
const name = "text-summary.md";
try {
  await writeFile(join(output, name), markdown, { flag: "wx", mode: 0o600 });
  const server = spawn(process.execPath, [fileURLToPath(new URL("./publish-artifact.mjs", import.meta.url)), output], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const input = createInterface({ input: server.stdout });
  const replies = input[Symbol.asyncIterator]();
  async function call(id, method, params) {
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const { value } = await replies.next();
    const response = JSON.parse(value);
    if (response.id !== id || !response.result || response.result.isError) throw new Error("Artifact publication failed");
    return response.result;
  }
  try {
    await call(1, "initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "text-summary", version: "1" },
    });
    server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const result = await call(2, "tools/call", { name: "publish_artifact", arguments: { path: name, name } });
    process.stdout.write(JSON.stringify({ artifacts: [result.structuredContent] }) + "\n");
  } finally {
    server.stdin.end();
    input.close();
  }
} finally {
  await rm(output, { recursive: true, force: true });
}
