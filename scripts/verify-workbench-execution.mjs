import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { link, rename, symlink, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";

export async function testExecution({ http, json, chat, chatRun, eventually, ownerA, ownerB, onTaskApproval, onTaskDelivered, onTaskFailed, onEvaluationRun }) {
  const fixture = (steps) => "P5 sandbox fixture " + JSON.stringify({ account: "a", steps });
  const completed = (row) => row && ["completed", "failed", "cancelled"].includes(row.status);
  const finish = (run) => eventually(() => chatRun(run, ownerA), completed);
  const createProject = (name, options = ownerA, git = false) => json("/api/projects", {
    ...options, expect: 201, data: { name, git, files: [
      { path: "east/input.txt", content: "east input" }, { path: "west/input.txt", content: "west input" },
      { path: "east/readme.md", content: "# East" }, { path: "east/report.html", content: "<h1>East</h1>" },
      { path: "east/source.js", content: "export const zone = 'east';" },
    ] },
  });
  const project = await createProject("W3 Git project", ownerA, true);
  const other = await createProject("W3 private owner B", ownerB);
  const route = `/api/projects/${project.id}`;
  const read = { name: "read", args: { name: "east/input.txt" }, expect: "east input" };
  const write = (name, content) => ({ name: "write", args: { name, content }, expect: name });
  const publish = (path, name) => ({ name: "publish_artifact", args: { path, name }, expect: "Artifact ID:" });
  const submit = (steps, options = {}) => chat(ownerA.account, fixture(steps), randomUUID(), project.id, options);
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const v1 = "type,value\nversion,one\n";
  const v2 = "type,value\nversion,two\n";
  const first = await submit([read, { name: "read", args: { name: "west/input.txt" }, expect: "west input" },
    write("east/report.csv", v1), publish("east/report.csv", "report.csv"),
    publish("east/readme.md", "readme.md"), publish("east/report.html", "report.html")]);
  onEvaluationRun?.(first.runId);
  const result = await finish(first);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.answer, "P5 sandbox scenario passed");
  assert.ok(!Object.hasOwn(result, "workDir"));
  assert.equal(result.artifacts.length, 3, JSON.stringify(result));
  const [original, markdown, html] = result.artifacts;
  assert.equal(original.sha256, sha(v1));
  assert.equal(original.sourcePath, "east/report.csv");
  const directory = await json(`${route}/directory?session=${first.id}&path=east`, ownerA);
  assert.ok(directory.entries.some(({ path }) => path === "east/report.csv"));
  assert.ok(directory.entries.every(({ path }) => path.startsWith("east/")));
  await http(`${route}/directory?session=${first.id}&path=east`, { ...ownerB, expect: 404 });
  await http(`${route}/directory?path=../west`, { ...ownerA, expect: 400 });
  const artifact = "/api/workbench/artifacts";
  const file = (mode, path) => `${route}/${mode}?session=${first.id}&path=${encodeURIComponent(path)}`;
  assert.deepEqual((await json(file("preview", "east/report.csv"), ownerA)).rows[1], ["version", "one"]);
  assert.equal((await json(file("preview", "east/source.js"), ownerA)).format, "txt");
  assert.match((await http(file("html", "east/report.html"), ownerA)).headers.get("content-security-policy"), /sandbox/);
  assert.equal((await json(`${artifact}/${markdown.id}/preview`, ownerA)).content, "# East");
  assert.match((await http(`${artifact}/${html.id}/preview`, ownerA)).headers.get("content-security-policy"), /sandbox/);
  await http(file("download", "east/report.csv"), { ...ownerB, expect: 404 });
  await http(`${artifact}?project=${project.id}`, { ...ownerB, expect: 404 });
  await http(`${artifact}/${original.id}/download`, { ...ownerB, expect: 404 });

  const second = await submit([read, write("east/report.csv", v2), publish("east/report.csv", "report.csv")]);
  const newer = (await finish(second)).artifacts[0];
  assert.equal(newer.sha256, sha(v2));
  assert.equal(await (await http(`${artifact}/${original.id}/download`, ownerA)).text(), v1);
  assert.equal((await json(file("preview", "east/report.csv"), ownerA)).rows[1][1], "one");
  const namedInput = `/tmp/artifact-inputs/${newer.id}/report.csv`;
  const byName = await submit([
    { name: "import_artifact", args: { name: "report.csv" }, expect: namedInput },
    { name: "read", args: { name: namedInput }, expect: "version,two" },
  ]);
  assert.equal((await finish(byName)).answer, "P5 sandbox scenario passed");
  const unassigned = await chat(ownerA.account, fixture([
    { name: "import_artifact", args: { name: "report.csv" }, expect: "notFound" },
  ]));
  assert.equal((await finish(unassigned)).answer, "P5 sandbox scenario passed");
  assert.deepEqual((await json(`${artifact}?project=${project.id}&inputs=1&q=REPORT.CSV`, ownerA)).map(({ id }) => id),
    [newer.id, original.id]);
  const automatic = await submit([
    { name: "bash", args: { command: "printf 'sandbox check'" }, expect: "sandbox check" },
    write("east/input.txt", "auto updated"),
    { name: "read", args: { name: "east/input.txt" }, expect: "auto updated" },
  ], { approvalMode: "auto" });
  const automaticResult = await finish(automatic);
  assert.equal(automaticResult.answer, "P5 sandbox scenario passed");
  assert.deepEqual(automaticResult.approvalRecords.map(({ tool, outcome }) => ({ tool, outcome })),
    [{ tool: "bash", outcome: "autoApproved" }, { tool: "write", outcome: "autoApproved" }]);
  assert.equal((await json(`${route}/preview?path=east/input.txt`, ownerA)).content, "east input");
  for (const [options, expect] of [[{ projectId: other.id }, 404], [{ projectId: project.id, workDir: "../west" }, 400],
    [{ projectId: project.id, workDir: "east" }, 400], [{ artifactIds: [original.id] }, 404]]) {
    await http("/api/chat", { ...ownerA, expect, data: { id: randomUUID(), runId: randomUUID(), model: "qwen", prompt: "test", ...options } });
  }

  const task = randomUUID();
  const taskURI = `/api/automations/tasks/${task}`;
  const input = `/tmp/artifact-inputs/${original.id}/report.csv`;
  const taskPrompt = fixture([read, { name: "read", args: { name: input }, expect: "version,one" },
    write("east/input.txt", "approved update"), publish(input, "old-version.csv")]);
  await json("/api/automations/tasks", { ...ownerA, expect: 201,
    data: { id: task, title: "W3 scheduled project", topic: taskPrompt, model: "qwen", kind: "once",
      fireAt: new Date(Date.now() + 6000).toISOString(), projectId: project.id, artifactIds: [original.id] } });
  const taskState = async () => (await json("/api/automations", ownerA)).runs.find(({ task_id }) => task_id === task);
  const pending = await eventually(taskState, (row) => row?.approval_state === "waitingApproval" || completed(row));
  onEvaluationRun?.(pending.id);
  assert.equal(pending.approval_state, "waitingApproval", JSON.stringify(pending));
  assert.equal(pending.source, "once");
  const execution = await json(`/api/workbench/chats/${pending.execution_session}`, ownerA);
  const [run] = execution.runs;
  assert.ok(!Object.hasOwn(run.approval, "workDir"));
  assert.equal(run.approval.args.name, "east/input.txt");
  assert.equal(run.approval.before, "east input");
  assert.equal(run.inputs[0].sha256, sha(v1));
  const approval = `/api/workbench/runs/${run.id}/approval`;
  await http(approval, { ...ownerB, expect: 409, data: { id: run.approval.id, decision: "approve" } });
  await onTaskApproval?.(pending, run);
  await json(approval, { ...ownerA, data: { id: run.approval.id, decision: "approve" } });
  const delivered = await eventually(taskState, completed);
  assert.equal(delivered.status, "completed", JSON.stringify(delivered));
  assert.equal(delivered.artifacts[0].sha256, sha(v1));
  assert.equal((await json(`${route}/preview?session=${pending.execution_session}&path=east/input.txt`, ownerA)).content, "approved update");
  assert.equal((await json(`${route}/preview?path=east/input.txt`, ownerA)).content, "east input");
  assert.ok((await json(`${artifact}?project=${project.id}`, ownerA)).some(({ id, runId }) => id === delivered.artifacts[0].id && runId === delivered.id));
  await onTaskDelivered?.(delivered, run);
  await http("/api/chat", { ...ownerA, expect: 409, data: {
    id: pending.execution_session, runId: randomUUID(), model: "qwen", prompt: "Continue",
  } });

  const workspace = (await json("/api/workspace", ownerA)).id;
  const shared = await createProject("W3 deleted directory");
  const root = join(process.env.P1_DATA_DIR, "projects", workspace, shared.id, "files");
  await symlink("west", join(root, "linked"));
  await http(`/api/projects/${shared.id}/directory?path=linked`, { ...ownerA, expect: 400 });
  await unlink(join(root, "linked"));
  const alias = join(root, "east", "sibling.txt");
  await link(join(root, "west", "input.txt"), alias);
  const unsafe = await chat(ownerA.account, fixture([read]), randomUUID(), shared.id);
  assert.equal((await finish(unsafe)).error, "workDirectoryMissing");
  await unlink(alias);
  const plain = await chat(ownerA.account, fixture([read]), randomUUID(), shared.id);
  assert.equal((await finish(plain)).answer, "P5 sandbox scenario passed");
  await http(`${taskURI}/execution`, { ...ownerA, expect: 400, data: { projectId: shared.id, workDir: "east" } });
  await json(`${taskURI}/execution`, { ...ownerA, data: { projectId: shared.id, artifactIds: [] } });
  await rename(root, root + "-moved");
  const missingRun = randomUUID();
  await json(`${taskURI}/run`, { ...ownerA, data: { id: missingRun }, expect: 202 });
  const missing = await eventually(async () => (await json("/api/automations", ownerA)).runs.find(({ id }) => id === missingRun), completed);
  assert.equal(missing.error, "workDirectoryMissing");
  await onTaskFailed?.(missing);
  console.log("W3 project root, subdirectories, file and artifact previews, immutable inputs, automation approval, Git drafts and scope checks passed");
}
