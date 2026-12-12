import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { verifyImageBrowser } from "./verify-image-browser.mjs";

export async function testChatImages({ http, json, ownerA, ownerB, ownerCookie }) {
  const endpoint = "/api/chat";
  const id = randomUUID();
  const runId = randomUUID();
  const canvas = () => sharp({ create: { width: 48, height: 32, channels: 3, background: "#94b39a" } });
  const png = new File([await canvas().png().toBuffer()], "clipboard.png", { type: "image/png" });
  const jpeg = new File([await canvas().jpeg().toBuffer()], "upload.jpg", { type: "application/octet-stream" });
  const invalid = new File(["plain text"], "spoofed.png", { type: "image/png" });
  const filesUrl = "/api/workbench/files";
  const upload = (name, body, expect = 200) => http(filesUrl + "?name=" + encodeURIComponent(name), {
    ...ownerA, body, headers: { "Content-Type": "application/octet-stream" }, expect,
  });
  const pixels = randomBytes(1500 * 1100 * 3);
  const screenshot = await sharp(pixels, { raw: { width: 1500, height: 1100, channels: 3 } })
    .png({ compressionLevel: 0 }).toBuffer();
  assert.ok(screenshot.length > 4 * 1024 * 1024);
  for (const [name, bytes] of [
    ["截图 (1).PNG", screenshot], ["photo.jpeg", Buffer.from(await jpeg.arrayBuffer())],
    ["binary.bin", Buffer.from([0, 1, 255, 254])], ["long.txt", Buffer.alloc(80000, 65)],
  ]) {
    await upload(name, bytes);
    const url = filesUrl + "?name=" + encodeURIComponent(name);
    const response = await http(url, ownerA);
    assert.match(response.headers.get("content-disposition"), /^attachment;/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.ok((await json(filesUrl, ownerA)).includes(name));
    assert.ok(!(await json(filesUrl + "?text=1", ownerA)).includes(name));
    await http(url, { ...ownerB, expect: 404 });
    await http(url, { expect: 401 });
  }
  await upload("../outside.png", screenshot, 400);
  await upload(".hidden.png", screenshot, 400);
  await upload("large.bin", Buffer.alloc(32 * 1024 * 1024 + 1), 413);
  const project = await json("/api/projects", { ...ownerA, expect: 201, data: { name: "Image preview" } });
  const root = join(process.env.P1_DATA_DIR, "projects", ownerA.workspace, project.id, "files");
  await writeFile(join(root, "test.png"), screenshot);
  await symlink("test.png", join(root, "link.png"));
  const download = "/api/projects/" + project.id + "/download?path=";
  assert.deepEqual(Buffer.from(await (await http(download + "test.png", ownerA)).arrayBuffer()), screenshot);
  await http(download + "test.png", { ...ownerB, expect: 404 });
  await http(download + "link.png", { ...ownerA, expect: 400 });
  await http(download + "../test.png", { ...ownerA, expect: 400 });
  console.log("W5 workspace binary round trips, large PNG project downloads, text-tool boundaries and ownership passed");

  const submission = (model, files) => {
    const body = new FormData();
    body.set("message", JSON.stringify({ id, runId, model, prompt: "" }));
    for (const file of files) body.append("images", file);
    return body;
  };
  const catalog = (await json("/api/capabilities", ownerA)).modelOptions.models;
  assert.equal(catalog.find(({ id }) => id === "deepseek")?.imageInput, true);
  assert.equal(catalog.find(({ id }) => id === "qwen")?.imageInput, false);

  const wrongModel = await json(endpoint, { ...ownerA, body: submission("qwen", [png]), expect: 409 });
  assert.deepEqual(wrongModel, { error: "imageModelRequired" });
  const wrongFormat = await json(endpoint, { ...ownerA, body: submission("deepseek", [invalid]), expect: 400 });
  assert.deepEqual(wrongFormat, { error: "invalidChatImage" });
  const excess = await json(endpoint, { ...ownerA, body: submission("deepseek", Array(5).fill(png)), expect: 400 });
  assert.deepEqual(excess, { error: "tooManyChatImages" });
  const large = new File([Buffer.alloc(10 * 1024 * 1024 + 1)], "large.png", { type: "image/png" });
  const tooLarge = await json(endpoint, { ...ownerA, body: submission("deepseek", [large]), expect: 413 });
  assert.deepEqual(tooLarge, { error: "chatImageTooLarge" });
  await http("/api/workbench/chats/" + id, { ...ownerA, expect: 404 });

  const full = new File([screenshot], png.name, { type: "image/png" });
  const send = () => json(endpoint, { ...ownerA, body: submission("deepseek", [full, jpeg]), expect: 202 });
  assert.deepEqual(await send(), { id, runId });
  assert.deepEqual(await send(), { id, runId });
  const { runs } = await json("/api/workbench/chats/" + id, ownerA);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].prompt, "");
  assert.deepEqual(runs[0].images.map(({ name }) => name), [png.name, jpeg.name]);
  for (const [index, image] of runs[0].images.entries()) {
    const path = "/api/workbench/chat-images/" + image.id;
    const response = await http(path, ownerA);
    assert.equal(response.headers.get("content-type"), index ? "image/jpeg" : "image/png");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const original = Buffer.from(await response.arrayBuffer());
    if (!index) assert.deepEqual(original, screenshot);
    const thumb = await http(path + "?thumbnail", ownerA);
    const preview = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata();
    assert.equal(preview.width, 240);
    await http(path + "?thumbnail", { ...ownerB, expect: 404 });
    const metadata = await sharp(original).metadata();
    assert.equal(metadata.format, index ? "jpeg" : "png");
    await http(path, { ...ownerB, expect: 404 });
    await http(path, { expect: 401 });
  }
  await http("/api/workbench/chats/" + id, { ...ownerB, expect: 404 });
  await http(endpoint, { ...ownerB, body: submission("deepseek", [png]), expect: 404 });
  await json("/api/workbench/runs/" + runId + "/cancel", { ...ownerA, data: {} });
  if (process.env.P5_TEST_CHROME) await verifyImageBrowser(id, ownerCookie);
  console.log("W5 PNG/JPEG upload, private preview, model gating and idempotent attachment binding passed");
}
