import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";

const execute = promisify(execFile);
const api = "/api/workbench";
const file = (name) => `${api}/files?name=${encodeURIComponent(name)}`;
const download = (id) => `${api}/artifacts/${id}/download`;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const step = (name, args, expect, delay) => ({ name, args, expect, delay });
const fixture = (tenant, steps, checks) => "P5 sandbox fixture " + JSON.stringify({ tenant, steps, ...checks });
const container = ({ runId }) => `p5-chat-${runId.replaceAll("-", "")}`;

async function liveSandbox(run) {
  try {
    const { stdout } = await execute("docker", ["inspect", "--format",
      "{{.State.Running}} {{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}}", container(run)]);
    if (stdout.trim() === "false none true") return false;
    assert.equal(stdout.trim(), "true none true");
    return true;
  } catch (error) {
    if (/no such (object|container)/i.test(error.stderr ?? "")) return false;
    throw error;
  }
}

async function remainingStage(run) {
  const root = process.env.P5_ARTIFACT_STAGING_DIR;
  for (const tenant of await readdir(root)) {
    if (!/^[0-9a-f-]{36}$/.test(tenant)) continue;
    for (const workspace of await readdir(join(root, tenant)).catch(() => [])) {
      const path = join(root, tenant, workspace, run.runId);
      if (await stat(path).catch(() => null) || await stat(path + ".ext2").catch(() => null)) return true;
    }
  }
  return false;
}

async function sandboxMounts(run) {
  const { stdout } = await execute("docker", ["inspect", "--format", "{{json .Mounts}}", container(run)]);
  return JSON.parse(stdout);
}

async function presentOutput(run, path) {
  const output = (await sandboxMounts(run).catch(() => [])).find(({ Destination }) => Destination === "/run-output");
  return output && await stat(join(output.Source, "output", path)).catch(() => null);
}

async function childPid(run) {
  try {
    const { stdout } = await execute("docker", ["top", container(run), "-eo", "pid,comm"]);
    return stdout.match(/^\s*(\d+)\s+sleep\s*$/m)?.[1];
  } catch (error) {
    if (/no such (object|container)|is not running/i.test(error.stderr ?? "")) return;
    throw error;
  }
}

async function stopped(child) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await once(child, "exit");
  }
}

export async function testChatSandbox({ http, json, chat, chatRun, eventually, ownerA, ownerB, member, startWorker, restartWorker }) {
  const scenario = (owner, tenant, steps, options = {}) => chat(owner.account, owner.workspace,
    fixture(tenant, steps, options), options.chatId, options.save, options.projectId);
  const finish = async (run, owner, status = "completed") => {
    const outcome = await eventually(() => chatRun(run, owner), ({ status }) => ["completed", "cancelled", "failed"].includes(status));
    assert.equal(outcome.status, status, JSON.stringify(outcome));
    if (status === "completed") assert.equal(outcome.answer, "P5 sandbox scenario passed");
    await eventually(() => liveSandbox(run), (running) => !running);
    await eventually(() => remainingStage(run), (present) => !present);
    return outcome;
  };
  const peer = startWorker();
  let outcome;
  let first;
  try {
    const runA = [
      step("read", { name: "temporary.txt" }, "File does not exist"),
      step("write", { name: "temporary.txt", content: "before\n" }, "temporary.txt"),
      step("bash", { command: "printf A > /output/private-a; sleep 4; test ! -S /var/run/docker.sock && test ! -e /outside/marker.txt && test ! -e /output/private-b && printf 'shell\n' >> temporary.txt" }, '"exitCode":0'),
      step("edit", { name: "temporary.txt", oldText: "before", newText: "after" }, "temporary.txt"),
      step("read", { name: "temporary.txt" }, "after"),
      step("save_workspace_file", { path: "temporary.txt", name: "saved-p5.txt" }, "saved-p5.txt"),
      step("publish_artifact", { path: "temporary.txt", name: "result.txt" }, "result.txt"),
    ];
    const runB = [
      step("bash", { command: "printf B > /output/private-b; test ! -e /output/private-a; sleep 4; test ! -e /output/private-a" }, '"exitCode":0'),
      step("read", { name: "temporary.txt" }, "File does not exist"),
      step("write", { name: "temporary.txt", content: "only B\n" }, "temporary.txt"),
      step("read", { name: "temporary.txt" }, "only B"),
      step("publish_artifact", { path: "temporary.txt", name: "result.txt" }, "result.txt"),
    ];
    first = await scenario(ownerA, "a", runA, { save: true, present: ["read", "write", "edit", "bash", "save_workspace_file"],
      absent: ["read_workspace_file", "write_workspace_file"] });
    const second = await scenario(ownerB, "b", runB, { absent: ["save_workspace_file"] });
    const sources = await Promise.all([[first, ownerA], [second, ownerB]].map(async ([run, owner]) => {
      await eventually(() => liveSandbox(run), Boolean);
      const mounts = await sandboxMounts(run);
      const output = mounts.find(({ Destination }) => Destination === "/run-output");
      assert.equal(output.RW, true);
      assert.equal(output.Source.split("/").at(-1), run.runId);
      assert.equal(output.Source.split("/").at(-2), owner.workspace);
      assert(!mounts.some(({ Source, Destination }) => /docker\.sock/.test(Source + Destination)));
      return output.Source;
    }));
    assert.notEqual(...sources);
    [outcome] = await Promise.all([
      finish(first, ownerA),
      finish(second, ownerB).then(async (result) => {
        assert.equal(await (await http(download(result.artifacts[0].id), ownerB)).text(), "only B\n");
      }),
    ]);
    const held = await scenario(ownerA, "a", [step("write", { name: "/output/private-a", content: "held run" }, "private-a")],
      { marker: "holding-slot", finishDelay: 20000 });
    await eventually(() => stat(join(process.env.P3_SANDBOX_SPOOL, "fixture-holding-slot")).catch(() => null), Boolean);
    const heldMount = (await sandboxMounts(held)).find(({ Destination }) => Destination === "/run-output");
    const sameTenant = await scenario(ownerA, "a", [
      step("bash", { command: "test ! -e /output/private-a && test ! -e /output/private-b && printf A2 > /output/private-a2 && sleep 3" }, '"exitCode":0'),
    ]);
    const quotaCheck = new pg.Client();
    await quotaCheck.connect();
    try {
      await eventually(() => quotaCheck.query("SELECT FROM p1_events WHERE run_id=$1 AND payload->>'sandboxState'='queued'",
        [sameTenant.runId]).then(({ rowCount }) => rowCount), Boolean);
      assert.equal(await liveSandbox(sameTenant), false);
    } finally {
      await quotaCheck.end();
    }
    await eventually(() => liveSandbox(sameTenant), Boolean);
    const ownOutput = (await sandboxMounts(sameTenant)).find(({ Destination }) => Destination === "/run-output");
    assert.equal(ownOutput.Source.split("/").at(-1), sameTenant.runId);
    assert.notEqual(ownOutput.Source, heldMount.Source);
    await Promise.all([finish(held, ownerA), finish(sameTenant, ownerA)]);
  } finally {
    await stopped(peer);
  }
  const artifact = outcome.artifacts[0].id;
  const expected = "after\nshell\n";
  assert.equal(sha(await (await http(download(artifact), ownerA)).text()), sha(expected));
  await http(download(artifact), { ...ownerB, expect: 404 });
  assert.equal(await (await http(file("saved-p5.txt"), ownerA)).text(), expected);
  await http(file("temporary.txt"), { ...ownerA, expect: 404 });
  await http(file("saved-p5.txt"), { ...ownerB, expect: 404 });

  const followUp = await scenario(ownerA, "a", [
    step("read", { name: "temporary.txt" }, "File does not exist"),
    step("import_workspace_file", { name: "saved-p5.txt" }, "saved-p5.txt"),
    step("read", { name: "saved-p5.txt" }, "after"),
    step("import_artifact", { id: artifact, name: "earlier.txt" }, "earlier.txt"),
    step("read", { name: "earlier.txt" }, "shell"),
  ], { chatId: first.id });
  await finish(followUp, ownerA);
  await finish(await scenario(ownerB, "b", [
    step("import_artifact", { id: artifact, name: "foreign.txt" }, "notFound"),
  ]), ownerB);

  await json(`${api}/files`, { ...ownerA, data: { name: "race.txt", content: "first" } });
  const race = await scenario(ownerA, "a", [
    step("import_workspace_file", { name: "race.txt" }, "race.txt"),
    step("edit", { name: "race.txt", oldText: "first", newText: "my edit" }, "race.txt", 1700),
    step("save_workspace_file", { path: "race.txt", name: "race.txt" }, "workspaceFileConflict"),
  ], { save: true, marker: "race-imported" });
  await eventually(() => stat(join(process.env.P3_SANDBOX_SPOOL, "fixture-race-imported")).catch(() => null), Boolean);
  await json(`${api}/files`, { ...ownerA, data: { name: "race.txt", content: "concurrent edit" } });
  await finish(race, ownerA);
  assert.equal(await (await http(file("race.txt"), ownerA)).text(), "concurrent edit");
  console.log("Real chat sandbox tool chain, private files, optimistic save, immutable artifact, tenant-specific model keys and authorized imports passed");

  const project = await json("/api/projects", { ...ownerA, data: { name: "Versioned output" }, expect: 201 });
  const versions = await scenario(ownerA, "a", [
    step("bash", { command: "if failure=$(dd if=/dev/zero of=/output/fill bs=1M count=8 2>&1); then exit 1; fi; [[ $failure == *'No space left on device'* ]] && test -s /output/fill && rm /output/fill && printf 'byte limit'" }, "byte limit"),
    step("bash", { command: "for ((n=0;n<120;n++)); do if ! ( : > /output/inode-$n ) 2>/dev/null; then break; fi; done; rm -f /output/inode-* && (( n > 16 && n < 120 )) && printf 'inode limit'" }, "inode limit"),
    step("bash", { command: "printf 'regular text' > /output/original.txt && ln /output/original.txt /output/hard.txt && ln -s original.txt /output/link.txt" }, '"exitCode":0'),
    step("publish_artifact", { path: "/output/hard.txt", name: "hard.txt" }, "not a supported text file"),
    step("publish_artifact", { path: "/output/link.txt", name: "link.txt" }, "Sandbox file operation failed"),
    step("write", { name: "/output/report.md", content: "first version\n" }),
    { ...step("publish_artifact", { path: "/output/report.md", name: "report.md" }), callId: "version_first" },
    step("write", { name: "/output/report.md", content: "second version\n" }),
    { ...step("publish_artifact", { path: "/output/report.md", name: "report.md" }), callId: "version_second" },
    step("bash", { command: "rm /output/report.md" }),
    { ...step("publish_artifact", { path: "/output/report.md", name: "report.md" }, "Artifact ID"), callId: "version_first" },
  ], { projectId: project.id });
  const paired = await finish(versions, ownerA);
  assert.equal(paired.artifacts.length, 2);
  assert.notEqual(paired.artifacts[0].id, paired.artifacts[1].id);
  const projectArtifacts = (await json("/api/projects/" + project.id, ownerA)).artifacts;
  assert.deepEqual(projectArtifacts.map(({ id }) => id), paired.artifacts.map(({ id }) => id));
  for (const [index, expected] of ["first version\n", "second version\n"].entries()) {
    const { id, sha256 } = projectArtifacts[index];
    assert.equal(sha256, sha(expected));
    assert.equal(sha(await (await http(download(id), ownerA)).text()), sha256);
    await http(download(id), { ...ownerB, expect: 404 });
  }
  console.log("Real output mount hit byte and inode limits, preserved both selected versions and reused the first request ID");

  const slow = [step("bash", { command: "printf started > /output/started; sleep 60" })];
  const cancellation = await scenario(ownerA, "a", slow);
  await eventually(() => presentOutput(cancellation, "started"), Boolean);
  const cancelPid = await eventually(() => childPid(cancellation), Boolean);
  await http(`${api}/runs/${cancellation.runId}/cancel`, { ...ownerA, data: {} });
  await finish(cancellation, ownerA, "cancelled");
  await eventually(() => stat("/proc/" + cancelPid).catch(() => null), (entry) => !entry);
  await member(ownerA.account, ownerA.workspace, "member-a", "member");
  const revoked = await scenario({ ...ownerA, account: "member-a" }, "a", slow);
  await eventually(() => presentOutput(revoked, "started"), Boolean);
  const revokePid = await eventually(() => childPid(revoked), Boolean);
  await member(ownerA.account, ownerA.workspace, "member-a", "remove");
  await finish(revoked, ownerA, "cancelled");
  await eventually(() => stat("/proc/" + revokePid).catch(() => null), (entry) => !entry);
  const timed = await scenario(ownerB, "b", [
    step("bash", { command: "sleep 60" }, '"timedOut":true'),
    step("read", { name: "probe.txt" }, "chatSandboxUnavailable"),
  ]);
  const timeoutPid = await eventually(() => childPid(timed), Boolean);
  await finish(timed, ownerB);
  await eventually(() => stat("/proc/" + timeoutPid).catch(() => null), (entry) => !entry);
  console.log("Real sandbox cancellation, member revocation and command timeout reclaimed task containers");

  const admin = new pg.Client();
  await admin.connect();
  let recovery;
  let published;
  try {
    await admin.query("BEGIN");
    await admin.query("LOCK TABLE artifacts IN SHARE MODE");
    recovery = await scenario(ownerA, "a", [
      step("write", { name: "recovery.txt", content: "persisted result" }),
      step("publish_artifact", { path: "recovery.txt", name: "recovery.txt" }),
    ]);
    published = await eventually(async () =>
      (await admin.query("SELECT artifact_delivery FROM p1_runs WHERE id = $1", [recovery.runId])).rows[0]?.artifact_delivery,
    Boolean);
    await eventually(() => liveSandbox(recovery), (running) => !running);
    await restartWorker();
    await admin.query("COMMIT");
    // The replacement Worker finishes delivery; it does not repeat the tool calls.
    const result = await finish(recovery, ownerA);
    assert.deepEqual(result.artifacts.map(({ id }) => id), published.files.map(({ id }) => id));
    assert.equal(await (await http(download(result.artifacts[0].id), ownerA)).text(), "persisted result");
  } finally {
    await admin.end();
  }
  console.log("Worker restart after durable staging published the original artifact ID exactly once");

  const interrupted = new pg.Client();
  await interrupted.connect();
  try {
    const run = await scenario(ownerA, "a", [
      step("write", { name: "/output/restart.md", content: "before final reply" }),
      step("publish_artifact", { path: "/output/restart.md", name: "restart.md" }),
    ], { finishDelay: 15000 });
    const selection = await eventually(async () => (await interrupted.query(`
      SELECT s.id FROM p5_chat_artifact_staging s JOIN p1_runs r ON r.id=s.run_id
      WHERE s.run_id=$1 AND r.artifact_delivery IS NULL`, [run.runId])).rows[0], Boolean);
    await restartWorker("SIGTERM");
    const result = await eventually(() => chatRun(run, ownerA), ({ status }) => status === "completed");
    assert.deepEqual(result.artifacts.map(({ id }) => id), [selection.id]);
    assert.equal(await (await http(download(selection.id), ownerA)).text(), "before final reply");
    await eventually(() => remainingStage(run), (present) => !present);

    const expired = await scenario(ownerA, "a", [
      step("write", { name: "/output/expired.md", content: "expired selection" }),
      step("publish_artifact", { path: "/output/expired.md", name: "expired.md" }),
    ], { finishDelay: 15000 });
    const stale = await eventually(async () => (await interrupted.query(
      "SELECT id FROM p5_chat_artifact_staging WHERE run_id=$1", [expired.runId])).rows[0], Boolean);
    await interrupted.query("UPDATE p5_chat_artifact_staging SET staged_at=clock_timestamp() - interval '25 hours' WHERE id=$1", [stale.id]);
    await restartWorker();
    const terminal = await finish(expired, ownerA, "failed");
    assert.equal(terminal.error, "artifactDeliveryExpired");
    assert.deepEqual(terminal.artifacts, []);
    assert.equal((await interrupted.query("SELECT id FROM p5_chat_artifact_staging WHERE run_id=$1", [expired.runId])).rowCount, 0);
    await http(download(stale.id), { ...ownerA, expect: 404 });
  } finally { await interrupted.end(); }
  console.log("Worker restart before the final reply recovered the tool-acknowledged snapshot and discarded an expired selection");
}
