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

test("large image inputs keep originals and deliver smaller metadata-free model copies", async (t) => {
  const { randomBytes } = await import("node:crypto");
  const { default: sharp } = await import("sharp");
  const { validateChatImages, promptImages } = await import("../src/workbench/chat/images.js");
  const bytes = await sharp(randomBytes(1600 * 1100 * 3), { raw: { width: 1600, height: 1100, channels: 3 } })
    .withMetadata().png().toBuffer();
  const file = new File([bytes], "large.png", { type: "image/png" });
  const [stored] = await validateChatImages([file]);
  assert.deepEqual(stored.bytes, bytes);
  const { planImageFiles, publishImageFiles } = await import("../src/workbench/chat/image-files.js");
  const { randomUUID } = await import("node:crypto");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(tmpdir() + "/image-usage-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.P1_DATA_DIR;
  process.env.P1_DATA_DIR = root;
  t.after(() => { if (previous) process.env.P1_DATA_DIR = previous; else delete process.env.P1_DATA_DIR; });
  const workspace = randomUUID();
  const plan = await planImageFiles(workspace, root, "2026-12-12", [stored]);
  await publishImageFiles(plan, root, async () => {});
  const row = { mime_type: stored.mimeType, sha256: stored.sha256, byte_size: bytes.length };
  const [image] = await promptImages({ query: async () => ({ rows: [row] }) }, workspace, "b");
  const compressed = Buffer.from(image.data, "base64");
  assert.equal(image.mimeType, "image/jpeg");
  assert.ok(compressed.length < bytes.length);
  assert.equal((await sharp(compressed).metadata()).exif, undefined);
  const full = new File([Buffer.alloc(9 * 1024 * 1024)], "test.png");
  await assert.rejects(validateChatImages(Array(4).fill(full)), /chatImageTooLarge/);
});

test("image storage never follows upload symlinks and rolls back only new objects", async (t) => {
  const { planImageFiles, publishImageFiles, originalBytes } = await import("../src/workbench/chat/image-files.js");
  const { randomUUID } = await import("node:crypto");
  const { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "image-files-"));
  const previous = process.env.P1_DATA_DIR;
  process.env.P1_DATA_DIR = root;
  t.after(async () => {
    if (previous) process.env.P1_DATA_DIR = previous;
    else delete process.env.P1_DATA_DIR;
    await rm(root, { recursive: true, force: true });
  });
  const workspace = randomUUID();
  const work = join(root, "project");
  const store = join(root, "chat-images", workspace);
  await mkdir(work);
  const date = "2026-12-12";
  const image = (text) => ({ name: "../a.png", bytes: Buffer.from(text), mimeType: "image/png" });
  const plan = (...items) => planImageFiles(workspace, work, date, items);
  await symlink(root, join(work, "uploads"));
  await assert.rejects(plan(image("first")), /fileForbidden/);
  await unlink(join(work, "uploads"));
  const first = image("first");
  const initial = await plan(first);
  assert.equal(initial.growth, first.bytes.length * 2);
  await publishImageFiles(initial, work, async () => {});
  assert.match(first.path, /^uploads\/2026-12-12\/_a\.png$/);
  const second = image("second");
  const retry = await plan(image("first"), second);
  assert.equal(retry.growth, second.bytes.length * 2);
  await assert.rejects(publishImageFiles(retry, work, async () => { throw new Error("insert failed"); }), /insert failed/);
  await assert.rejects(access(join(work, second.path)), { code: "ENOENT" });
  assert.deepEqual(await readdir(store), [first.sha256]);
  assert.deepEqual(await readFile(join(work, first.path)), first.bytes);
  await writeFile(join(store, first.sha256), "wrong");
  await assert.rejects(originalBytes(workspace, { sha256: first.sha256, byte_size: 5 }), /unavailable/);
});
