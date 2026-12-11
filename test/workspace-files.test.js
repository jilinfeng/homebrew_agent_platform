import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listFiles, readWorkspaceFile, workspaceTools, writeWorkspaceFile } from "../src/workbench/workspaces/files.js";

test("workspace tools share the same file boundary as downloads", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "agent-workbench-files-")));
  const previous = process.env.P1_DATA_DIR;
  process.env.P1_DATA_DIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.P1_DATA_DIR;
    else process.env.P1_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });

  const workspace = randomUUID();
  const other = randomUUID();
  const [list, read, write] = workspaceTools(workspace, writeWorkspaceFile);
  assert.deepEqual([list.name, read.name, write.name], [
    "list_workspace_files", "read_workspace_file", "write_workspace_file",
  ]);

  await write.execute("write", { name: "便签.md", content: "only owner" });
  assert.equal(await readWorkspaceFile(workspace, "便签.md"), "only owner");
  assert.deepEqual(await listFiles(other), []);
  await assert.rejects(readWorkspaceFile(other, "便签.md"), { code: "ENOENT" });
  assert.deepEqual(await listFiles(workspace), ["便签.md"]);

  const outside = join(directory, "outside.txt");
  const allowed = join(directory, "files", workspace);
  await writeFile(outside, "outside");
  await symlink(outside, join(allowed, "symlink.txt"));
  await link(outside, join(allowed, "hardlink.txt"));
  for (const name of ["../outside.txt", outside, "symlink.txt", "hardlink.txt"]) {
    await assert.rejects(read.execute("read", { name }));
    await assert.rejects(write.execute("write", { name, content: "changed" }));
  }
  await assert.rejects(writeWorkspaceFile(workspace, "large.txt", "字".repeat(30000)), /fileTooLarge/);
  assert.equal(await readFile(outside, "utf8"), "outside");
});
