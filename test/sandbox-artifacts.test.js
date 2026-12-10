import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("sandbox MCP stages regular UTF-8 output files and rejects traversal and links", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "artifact-mcp-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const content = "# 统计";
  await writeFile(join(directory, "summary"), content);
  await writeFile(join(directory, "linked"), content);
  await link(join(directory, "linked"), join(directory, "hard"));
  await symlink(join(directory, "summary"), join(directory, "soft"));
  await writeFile(join(directory, "binary"), Buffer.from([0xff]));
  const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
  const calls = ["summary", "../summary", "hard", "soft", "binary"].map((path, index) =>
    request(index + 3, "tools/call", { name: "publish_artifact", arguments: { path, name: "summary.md" } }));
  const { status, stdout } = spawnSync(process.execPath, [
    fileURLToPath(new URL("../sandbox/publish-artifact.mjs", import.meta.url)), directory,
  ], {
    input: [request(1, "initialize"), request(2, "tools/list"), ...calls].map((item) => JSON.stringify(item)).join("\n") + "\n",
    encoding: "utf8",
  });
  assert.equal(status, 0);
  const [initialize, list, valid, ...invalid] = stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(initialize.result.capabilities, { tools: {} });
  assert.deepEqual(list.result.tools.map(({ name }) => name), ["publish_artifact"]);
  assert.deepEqual(valid.result.structuredContent, { name: "summary.md", content });
  assert.deepEqual(invalid.map(({ result }) => result.isError), [true, true, true, true]);
});
