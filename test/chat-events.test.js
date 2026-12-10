import assert from "node:assert/strict";
import test from "node:test";
import { streamEvents } from "../src/workbench/http.js";

test("SSE rejects malformed and out-of-range cursors before querying the database", async () => {
  for (const [query, headers] of [
    ["?after=9999999999", {}],
    ["", { "Last-Event-ID": "2147483648" }],
    ["?after=-1", {}],
    ["", { "Last-Event-ID": "not-a-sequence" }],
  ]) {
    const request = new Request(`http://localhost/events${query}`, { headers });
    await assert.rejects(streamEvents(request, "workspace", "run"), { message: "invalidMessage", status: 400 });
  }
});
