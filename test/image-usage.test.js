import assert from "node:assert/strict";
import test from "node:test";
import { tokenEstimate } from "../src/usage/runtime.js";

test("image budget estimates count vision tokens instead of encoded payload size", () => {
  const image = { type: "image", mimeType: "image/png" };
  const small = { messages: [{ content: [{ ...image, data: "AAAA" }] }] };
  const large = { messages: [{ content: [{ ...image, data: "AAAA".repeat(400000) }] }] };
  const vision = { input: ["text", "image"] };
  const text = { input: ["text"] };
  assert.equal(tokenEstimate(large, vision), tokenEstimate(small, vision));
  assert.equal(tokenEstimate(large, vision) - tokenEstimate(large, text), 1024);
});

test("large image inputs keep originals and deliver smaller metadata-free model copies", async () => {
  const { randomBytes } = await import("node:crypto");
  const { default: sharp } = await import("sharp");
  const { validateChatImages, promptImages } = await import("../src/workbench/chat/images.js");
  const bytes = await sharp(randomBytes(1600 * 1100 * 3), { raw: { width: 1600, height: 1100, channels: 3 } })
    .withMetadata().png().toBuffer();
  const file = new File([bytes], "large.png", { type: "image/png" });
  const [stored] = await validateChatImages([file]);
  assert.deepEqual(stored.bytes, bytes);
  const [image] = await promptImages({ query: async () => ({ rows: [{ mime_type: stored.mimeType, bytes }] }) }, "a", "b");
  const compressed = Buffer.from(image.data, "base64");
  assert.equal(image.mimeType, "image/jpeg");
  assert.ok(compressed.length < bytes.length);
  assert.equal((await sharp(compressed).metadata()).exif, undefined);
  const full = new File([Buffer.alloc(9 * 1024 * 1024)], "test.png");
  await assert.rejects(validateChatImages(Array(4).fill(full)), /chatImageTooLarge/);
});
