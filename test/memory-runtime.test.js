import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { canReplayMemory, fitMemory, memorySelection, prepareMemory } from "../src/capabilities/memory-runtime.js";

const note = (title, props) => ({
  id: randomUUID(), title, revision: 1, projectId: null, kind: "preference",
  content: "personal detail", summary: "use Chinese", ...props,
});

test("project conventions override global defaults and the personal snapshot contains only summaries when available", () => {
  const personal = note("Language");
  const project = note(" language ", { projectId: randomUUID(), content: "repository text", summary: "use English" });
  const other = note("Format");
  const selected = memorySelection([personal, project, other, note("Noise", { kind: "fact" })], "language");
  assert.deepEqual(selected.refs.map((ref) => ref.id), [project.id, other.id]);
  assert.deepEqual(Object.keys(selected.files.personal), [other.id]);
  assert.match(selected.files.project[project.id], /repository text/);
  assert.doesNotMatch(selected.files.personal[other.id], /personal detail/);
});

test("recall skips oversized notes intact, respects locked defaults and budgets the actual request", () => {
  const fixed = note("字体", { locked: true });
  const notes = [note("字体", { locked: false }), fixed, note("长文", { summary: "", content: "字".repeat(1000) }),
    ...Array.from({ length: 12 }, (_, i) => note("note " + i))];
  const { values } = memorySelection(notes, "字体");
  assert.equal(values[0].id, fixed.id);
  assert.ok(values.length <= 6);
  assert.ok(!values.some((v) => v.title === "长文"));
  const model = { contextWindow: 16384, input: ["text"] };
  const { prompt, refs } = fitMemory(values, { messages: [] }, model);
  assert.ok(refs.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(prompt)) <= 800);
  assert.equal(fitMemory(values, { messages: ["x".repeat(15500)] }, model).prompt, "");
});

test("temporary sessions have no memory surface and old transcripts require the same authorization and versions", async () => {
  const off = await prepareMemory({ temporary: true, project_id: null }, "hello", true);
  assert.deepEqual(off.tools, []);
  assert.equal(off.files, undefined);
  const prior = { stamp: "authorized", versions: [["id", 1]] };
  assert.ok(canReplayMemory(prior, prior));
  assert.equal(canReplayMemory(prior, off.context), false);
  assert.equal(canReplayMemory(prior, { ...prior, stamp: "rotated" }), false);
  assert.equal(canReplayMemory(prior, { ...prior, versions: [] }), false);
  assert.equal(canReplayMemory(prior, { ...prior, versions: [["id", 2]] }), false);
});

test("synonyms improve recall without treating every personal preference as relevant", () => {
  const duty = note("值班",{kind:"decision",content:"每九天换一次"});
  const ticket = note("工单",{kind:"decision",content:"缺陷记录统一编号"});
  const coat = note("外套",{summary:"我只喜欢深色外套"});
  const items = [coat,duty,ticket];
  assert.deepEqual(memorySelection(items,"之前约定的轮班周期是什么").refs.map(r=>r.id),[duty.id]);
  assert.deepEqual(memorySelection(items,"问题登记用什么前缀").refs.map(r=>r.id),[ticket.id]);
  assert.deepEqual(memorySelection(items,"我买上衣一般喜欢什么面料").refs,[]);
  assert.deepEqual(memorySelection(items,"17 加 28 等于多少").refs,[]);
});
