import test from "node:test";
import assert from "node:assert/strict";
import { capacityVictim, lifecycle } from "../src/capabilities/memory-lifecycle.js";
import { candidate } from "../src/capabilities/memory-extraction.js";

const day = 86400000;
const vote = (d, session = d) => ({ id: "run-" + d, created_at: new Date(day * d), session_id: session });

test("evidence is deduplicated per session and activation needs two sessions within 30 days", () => {
  assert.equal(lifecycle("preference", [vote(1)], false), null);
  assert.equal(lifecycle("preference", [vote(1), vote(9,1)], false), null);
  assert.equal(lifecycle("preference", [vote(1), vote(32)], false), null);
  const active = lifecycle("preference", [vote(31), vote(1), vote(10,1)], false);
  assert.deepEqual(active.evidence, ["run-1","run-31"]);
  assert.equal(active.stage, "active");
  assert.equal(+active.deadline, day * 121);
});

test("promotion requires three sessions spanning 14 to 90 days and does not promote volatile decisions", () => {
  const stage = (days) => lifecycle("preference", days.map((d) => vote(d)), false).stage;
  assert.equal(stage([1,4,14]), "active");
  assert.equal(stage([1,4,15]), "long");
  assert.equal(stage([1,85,91]), "long");
  assert.equal(stage([1,85,92]), "active");
  const decision = lifecycle("decision", [vote(1),vote(5),vote(20)], false);
  assert.equal(decision.stage, "active");
  assert.equal(+decision.deadline, 200 * day);
  assert.equal(lifecycle("decision", [vote(1)], true).deadline, null);
  assert.equal(candidate("以后周报改为自然周统计", true).explicit, true);
  assert.equal(candidate("以后改用英文回答", false).content, "默认使用英文回复");
});

test("capacity only retires eligible automatic entries, never manual, locked or long-term notes", () => {
  const notes = Array.from({ length: 40 }, (_, i) => ({
    sourceRun: String(i), stage: "long", kind: "preference", supportedAt: new Date(i * day),
  }));
  assert.equal(capacityVictim(notes, null), null);
  assert.equal(capacityVictim(notes, "project"), undefined);
  notes[0].stage = notes[2].stage = notes[5].stage = "active";
  notes[0].locked = true;
  assert.equal(capacityVictim([...notes, {stage:"active",kind:"preference"}], null), notes[2]);
  notes[5].expired = true;
  assert.equal(capacityVictim(notes, null), notes[5]);
  notes[5].stage = "archived";
  assert.equal(capacityVictim(notes, null), undefined);
});
