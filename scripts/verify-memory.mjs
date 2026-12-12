import pg from "pg";
import assert from "node:assert/strict";
import { withChrome } from "./chrome-session.mjs";

async function verifyMemoryControls() {
  await withChrome(process.env.P5_TEST_URL, async ({ signIn, wait, evaluate }) => {
    await signIn("a");
    const temp = 'document.querySelector(".composer-context button[aria-pressed]")';
    await wait(() => evaluate(`Boolean(${temp})`), "temporary conversation control");
    await evaluate(`${temp}.click()`);
    await wait(() => evaluate(`${temp}.getAttribute("aria-pressed") === "true"`), "enable temporary conversation");
    await evaluate(`Array.from(document.querySelectorAll(".feature-link"))
      .find(b => /专家与技能|Experts & skills/i.test(b.textContent)).click()`);
    await wait(() => evaluate('!!document.querySelector("#capability-title")'), "open capabilities");
    await evaluate('document.querySelector(".automation-tabs button:last-child").click()');
    await wait(() => evaluate('document.querySelectorAll(".memory-settings input").length >= 4'), "model consent choices");
    await evaluate('document.querySelector(".capability-subheading button").click()');
    await wait(() => evaluate('!!document.querySelector(".automation-form textarea")'), "open Markdown editor");
    assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
    console.log("W6 temporary conversation, consent controls and Markdown editor passed in mobile Chrome");
  });
}

export async function testMemory({ http, json, chat, chatRun, eventually, ownerA, ownerB }) {
  if (process.env.P5_TEST_CHROME) await verifyMemoryControls();
  const path = "/api/capabilities/memory";
  const settings = path + "-settings";
  const initial = await json(settings, ownerA);
  assert.deepEqual(initial.models, []);
  const note = { title: "W6 preference", content: "w6-private-marker", kind: "preference" };
  const created = await json(path, { ...ownerA, data: note, expect: 201 });
  const entry = path + "/" + created.id;
  await http(entry, { ...ownerB, method: "PATCH", data: created, expect: 404 });
  const tools = ["memory_search", "memory_read", "memory_edit"];
  const run = (scenario, id, execution) => chat(ownerA.account, "P5 sandbox fixture " +
    JSON.stringify({ account: "a", steps: [], ...scenario }), id, null, execution);
  const wait = (job) => eventually(() => chatRun(job, ownerA), (r) => (r.approval && !r.approvalDecision) || ["completed", "failed"].includes(r.status));
  async function finish(job) {
    const result = await wait(job);
    assert.equal(result.status, "completed", result.error);
    assert.equal(result.answer, "P5 sandbox scenario passed");
    return result;
  }
  const off = { absent: tools, noMemory: true };
  await finish(await run(off));
  await http(settings, { ...ownerA, method: "PATCH", data: { ...initial, models: ["qwen"], destinations: {} }, expect: 409 });
  const enabled = await json(settings, { ...ownerA, method: "PATCH", data: { ...initial, models: ["qwen"] } });
  await http(settings, { ...ownerA, method: "PATCH", data: initial, expect: 409 });
  const temp = await run(off, undefined, { temporary: true });
  await finish(temp);
  await finish(await run(off, temp.id));
  const ref = { scope: "personal", id: created.id };
  const steps = [
    { name: "memory_search", args: { query: "W6" }, expect: created.id },
    { name: "memory_read", args: ref, expect: note.content },
    { name: "memory_edit", args: { ...ref, ...note, content: "w6-approved", revision: created.revision }, expect: created.id },
  ];
  if (process.env.P5_CHAT_SANDBOX === "1") {
    steps.unshift({ name: "read", args: { name: "/memory/personal/entries/" + created.id + ".md" }, expect: note.content });
  }
  const edit = await run({ present: tools, steps, requireMemory: true }, undefined, { approvalMode: "auto" });
  const pending = await wait(edit);
  assert.equal(pending.approval?.tool, "memory_edit", JSON.stringify(pending));
  assert.ok(pending.approval.before.includes(note.content));
  assert.ok(pending.approval.content.includes("w6-approved"));
  assert.equal((await json(path, ownerA)).find((row) => row.id === created.id).content, note.content);
  await json("/api/workbench/runs/" + edit.runId + "/approval", { ...ownerA, data: { id: pending.approval.id, decision: "approve" } });
  const result = await finish(edit);
  assert.ok(result.memoryRefs.some((row) => row.id === created.id));
  const metrics = new pg.Client();
  await metrics.connect();
  try {
    const { rows } = await metrics.query("SELECT state,quality,memory_usage m FROM workbench_usage.ledger WHERE run_id=$1 AND metric='model'", [edit.runId]);
    assert.ok(rows.some(({m}) => m?.injectedBytes > 0 && m.toolBytes > 0 && m.guidanceBytes > 0), JSON.stringify(rows));
    assert.ok(rows.some(({m}) => m?.followup && m.resultBytes > 0 && m.estimatedTokens > 0));
    assert.ok(!JSON.stringify(rows).includes(note.content));
  } finally {
    await metrics.end();
  }
  const saved = (await json(path, ownerA)).find((row) => row.id === created.id);
  assert.equal(saved.content, "w6-approved");
  await http(entry, { ...ownerA, method: "PATCH", data: created, expect: 409 });
  const blocked = await run({ steps: [{ name: "memory_edit", args: { ...ref, ...note, revision: saved.revision } }] });
  const approval = (await wait(blocked)).approval;
  assert.equal(approval.tool, "memory_edit");
  await json(settings, { ...ownerA, method: "PATCH", data: { ...enabled, models: [] } });
  await json("/api/workbench/runs/" + blocked.runId + "/approval", { ...ownerA, data: { id: approval.id, decision: "approve" } });
  const revoked = await wait(blocked);
  assert.equal(revoked.status, "failed");
  assert.equal(revoked.error, "approvalChanged");
  assert.equal((await json(path, ownerA)).find((row) => row.id === created.id).content, "w6-approved");
  await finish(await run(off, edit.id));
  const transition = (action, revision, expect = 200, owner = ownerA) =>
    json(entry, { ...owner, method: "PATCH", expect, data: { action, revision } });
  await transition("archive", saved.revision, 404, ownerB);
  await transition("archive", saved.revision);
  const archived = (await json(path, ownerA)).find((row) => row.id === created.id);
  assert.equal(archived.stage, "archived");
  await transition("restore", saved.revision, 409);
  const restored = await transition("restore", archived.revision);
  assert.equal(restored.stage, "long");
  assert.equal(restored.locked, true);
  assert.equal(restored.content, saved.content);
  await json(entry, { ...ownerA, method: "DELETE", data: { revision: restored.revision } });
  const project = await json("/api/projects", { ...ownerA, expect: 201, data: { name: "Scoped archive", git: false, files: [] } });
  const isolated = await json(path, { ...ownerA, expect: 201, data: { ...note, projectId: project.id } });
  const clear = { action: "clear", projectId: project.id, versions: [[isolated.id, isolated.revision]] };
  await http(path + "-scope", { ...ownerB, data: clear, expect: 404 });
  await http(path + "-scope", { ...ownerA, data: { ...clear, versions: [] }, expect: 409 });
  await json(path + "-scope", { ...ownerA, data: clear });
  assert.deepEqual(await json(path + "?projectId=" + project.id, ownerA), []);
  assert.ok((await json(path, ownerA)).length > 0);
  if (initial.organizer === "qwen") {
    const off = await json(settings, ownerA);
    assert.equal(off.automatic, false);
    await http(settings, { ...ownerA, method: "PATCH", data: { ...off, automatic: true }, expect: 400 });
    const on = await json(settings, { ...ownerA, method: "PATCH", data: { ...off, models: ["qwen"], automatic: true } });
    assert.equal(on.automatic, true);
    assert.equal((await json(settings, ownerB)).automatic, false);
    assert.equal(on.semantic, false);
    const data = { ...on, semantic: true };
    let version = on.version;
    if (on.semanticAvailable) {
      const opted = await json(settings, { ...ownerA, method: "PATCH", data });
      assert.equal(opted.semantic, true);
      version = opted.version;
    } else await http(settings, { ...ownerA, method: "PATCH", data, expect: 400 });
    await json(settings, { ...ownerA, method: "PATCH", data: { ...off, version } });
  }
  console.log("W6 memory isolation, model consent, temporary sessions, recall, approved edit and revocation passed");
}
