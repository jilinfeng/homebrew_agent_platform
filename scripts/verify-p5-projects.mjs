import assert from "node:assert/strict";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { join } from "node:path";

const step = (name, args, expect) => ({ name, args, expect });
const read = (name, expect) => step("read", { name }, expect);
const write = (name, content) => step("write", { name, content }, name);
const run = (command, expect = '"exitCode":0') => step("bash", { command }, expect);
const projectURL = (project) => `/api/projects/${project.id}`;

export async function testProjects({ http, json, chat, chatRun, eventually, ownerA, ownerB, startWorker }) {
  const files = (project, owner = ownerA) => json(projectURL(project), owner);
  const create = (name, git, initial) => json("/api/projects",
    { ...ownerA, data: { name, git, files: initial }, expect: 201 });
  const launch = (project, steps, session, options) => chat(ownerA.account, ownerA.workspace,
    "P5 sandbox fixture " + JSON.stringify({ tenant: "a", steps, ...options }), session, false, project.id);
  const open = async (project, steps, session) => {
    const turn = await launch(project, steps, session);
    const result = await eventually(() => chatRun(turn, ownerA), ({ status }) => ["completed", "failed"].includes(status));
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(result.answer, "P5 sandbox scenario passed");
    return { ...turn, result };
  };
  const path = "src/main.py";
  const get = (project, path, session) => json(projectURL(project) + "/file?" + new URLSearchParams({ path, ...(session && { session }) }), ownerA)
    .then(({ content }) => content);
  const set = (project, session, path, content) => json(projectURL(project) + "/file", { ...ownerA, data: { session, path, content } });
  const merge = (project, session, action, data = {}, expect = 200) =>
    json(projectURL(project) + `/merge/${action}`, { ...ownerA, data: { session, ...data }, expect });

  const plain = await create("Plain shared project", false, []);
  const samePath = await create("Separate plain project", false, [{ path, content: "private project\n" }]);
  const plainA = await open(plain, [write(path, "created by A\n"), run("test ! -e .git")]);
  const plainB = await open(plain, [read(path, "created by A"), write(path, "overwritten by B\n"),
    { name: "publish_artifact", args: { path, name: "shared.txt" } }]);
  await open(plain, [read(path, "overwritten by B")], plainA.id);
  assert.equal(await get(plain, path), "overwritten by B\n");
  assert.equal(await get(samePath, path), "private project\n");
  assert.deepEqual((await files(plain)).artifacts.map(({ id }) => id), [plainB.result.artifacts[0].id]);
  assert.deepEqual((await files(samePath)).artifacts, []);
  await open(samePath, [read(path, "private project"),
    step("import_artifact", { id: plainB.result.artifacts[0].id, name: "other-project.txt" }, "notFound")]);
  await open(plain, [run("rm src/main.py")], plainB.id);
  await open(plain, [read(path, "File does not exist")], plainA.id);
  assert.deepEqual((await files(plain)).files, []);
  await http(projectURL(plain), { ...ownerB, expect: 404 });
  await http("/api/chat", { ...ownerB, data: { id: crypto.randomUUID(), runId: crypto.randomUUID(),
    prompt: "workspace boundary", model: "qwen", projectId: plain.id }, expect: 404 });
  console.log("Ordinary project writes and deletion persist across authorized chats and remain isolated from other projects and tenants");

  const tracked = await create("Git shared project", true, [{ path, content: "original\n" },
    { path: "tests/removed.py", content: "old tests\n" }]);
  const a = await open(tracked, [write(path, "draft A\n"), write("tests/new.py", "new test"),
    write("/tmp/one-turn.txt", "temporary"), run("rm tests/removed.py && test ! -e .git")]);
  const b = await open(tracked, [read(path, "original"), write(path, "draft B\n")]);
  await open(tracked, [read(path, "draft A"), read("tests/new.py", "new test"),
    read("tests/removed.py", "File does not exist"), read("/tmp/one-turn.txt", "File does not exist")], a.id);
  assert.equal(await get(tracked, path), "original\n");
  assert.equal(await get(tracked, path, b.id), "draft B\n");
  const peer = startWorker();
  try {
    const writing = await launch(tracked, [write("cancelled.txt", "saved before cancellation"),
      run("sleep 60")], a.id, { marker: "project-writing" });
    await eventually(() => stat(join(process.env.P3_SANDBOX_SPOOL, "fixture-project-writing")).catch(() => null), Boolean);
    const rival = await Promise.all([1, 2].map(() => http("/api/chat", {
      ...ownerA, data: { id: a.id, runId: crypto.randomUUID(), projectId: tracked.id, model: "qwen", prompt: "Another turn" }, expect: 409,
    })));
    assert.equal(rival.length, 2);
    await merge(tracked, a.id, "preview", {}, 409);
    await http("/api/workbench/runs/" + writing.runId + "/cancel", { ...ownerA, data: {} });
    await eventually(() => chatRun(writing, ownerA), ({ status }) => status === "cancelled");
    assert.equal(await get(tracked, "cancelled.txt", a.id), "saved before cancellation");
    const draft = await json(projectURL(tracked) + "?session=" + a.id, ownerA);
    assert(draft.files.includes("cancelled.txt"));
    await open(tracked, [read("cancelled.txt", "saved before cancellation"), run("rm cancelled.txt")], a.id);
  } finally {
    if (peer.exitCode === null && peer.signalCode === null) {
      peer.kill("SIGTERM");
      await once(peer, "exit");
    }
  }
  const previewA = await merge(tracked, a.id, "preview");
  const previewB = await merge(tracked, b.id, "preview");
  assert.match(previewA.diff, /\+draft A/);
  assert.match(previewA.diff, /new file mode/);
  assert.match(previewA.diff, /deleted file mode/);
  assert.equal(await get(tracked, path), "original\n", "Preview without confirmation changed HEAD");
  const approved = await merge(tracked, a.id, "confirm", { token: previewA.token });
  assert.match(approved.merged, /^[0-9a-f]{40}$/);
  assert.equal(await get(tracked, path), "draft A\n");
  await merge(tracked, b.id, "confirm", { token: previewB.token }, 409);
  const conflict = await merge(tracked, b.id, "preview");
  assert.deepEqual(conflict.conflicts, [path]);
  assert.equal(await get(tracked, path, b.id), "draft B\n");
  await merge(tracked, b.id, "sync", { target: conflict.target });
  assert.match(await get(tracked, path, b.id), /<<<<<<<|=======/);
  await set(tracked, b.id, path, "resolved together\n");
  const resolved = await merge(tracked, b.id, "preview");
  await merge(tracked, b.id, "confirm", { token: resolved.token });
  await open(tracked, [read(path, "resolved together"), read("tests/new.py", "new test")]);

  const c = await open(tracked, [write("alpha.txt", "alpha")]);
  const d = await open(tracked, [write("beta.txt", "beta")]);
  const oldC = await merge(tracked, c.id, "preview");
  await set(tracked, c.id, "alpha.txt", "alpha updated");
  await merge(tracked, c.id, "confirm", { token: oldC.token }, 409);
  await merge(tracked, c.id, "confirm", { token: (await merge(tracked, c.id, "preview")).token });
  await merge(tracked, d.id, "confirm", { token: (await merge(tracked, d.id, "preview")).token });
  assert.equal(await get(tracked, "alpha.txt"), "alpha updated");
  assert.equal(await get(tracked, "beta.txt"), "beta");
  console.log("Git worktree persistence, isolated drafts, preview cancellation, stale approvals, conflicts and non-conflicting merges passed");
}
