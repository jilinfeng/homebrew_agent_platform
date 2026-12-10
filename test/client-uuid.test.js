import assert from "node:assert/strict";
import test from "node:test";
import { clientUUID } from "../app/client-uuid.js";

test("client UUID uses getRandomValues and sets the UUID v4 version and variant", (t) => {
  t.mock.method(crypto, "randomUUID", () => assert.fail("randomUUID requires a secure browser context"));
  const random = t.mock.method(crypto, "getRandomValues", (bytes) => bytes.fill(255));
  assert.equal(clientUUID(), "ffffffff-ffff-4fff-bfff-ffffffffffff");
  assert.equal(random.mock.callCount(), 1);
});
