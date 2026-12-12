import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile, symlink, unlink, readdir } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { appendRunEvent } from "../src/workbench/chat/chats.js";
import { verifyImageBrowser } from "./verify-image-browser.mjs";

export async function testChatImages({ http, json, ownerA, ownerB, ownerCookie, fixtureDb }) {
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
  // No Worker is running yet. Finish each cancelled run so its chat can accept another turn.
  async function cancel(run) {
    await json("/api/workbench/runs/" + run + "/cancel", { ...ownerA, data: {} });
    await appendRunEvent(fixtureDb, run, { status: "cancelled" }, { status: "cancelled" });
  }
  await cancel(runId);
  const [first] = runs[0].images;
  assert.equal(first.scope, "workspace");
  assert.match(first.path, /^uploads\/\d{4}-\d\d-\d\d\/clipboard.png$/);
  assert.ok((await json(filesUrl, ownerA)).includes(first.path));
  const search = "/api/workbench/chats?q=" + encodeURIComponent(first.path.toUpperCase());
  assert.ok((await json(search, ownerA)).some((chat) => chat.id === id));
  assert.deepEqual(await json(search, ownerB), []);
  const downloadPath = filesUrl + "?name=" + encodeURIComponent(first.path);
  const response = await http(downloadPath, ownerA);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), screenshot);
  await http(downloadPath, { ...ownerB, expect: 404 });
  const reference = { kind: "workspace", path: first.path, sha256: response.headers.get("X-Image-SHA256") };
  const archive = join(process.env.P1_DATA_DIR, "chat-images", ownerA.workspace);
  const objects = await readdir(archive);
  assert.equal(objects.length, 2);
  async function attach(message, files = [], expect = 202) {
    const chat = message.id ?? randomUUID(), run = randomUUID();
    const body = new FormData();
    body.set("message", JSON.stringify({ ...message, id: chat, runId: run, model: "deepseek" }));
    for (const file of files) body.append("images", file);
    const result = await json(endpoint, { ...ownerA, body, expect });
    if (expect !== 202) return result;
    await cancel(run);
    return (await json("/api/workbench/chats/" + chat, ownerA)).runs.find((item) => item.id === run).images;
  }
  const before = await json(filesUrl, ownerA);
  const mixed = await attach({ id, imageSources: [reference, null] }, [jpeg]);
  assert.deepEqual(mixed.map((item) => item.path), runs[0].images.map((item) => item.path));
  assert.deepEqual(await json(filesUrl, ownerA), before);
  const other = new File([await png.arrayBuffer()], first.name, { type: "image/png" });
  const [collision] = await attach({ id }, [other]);
  assert.notEqual(collision.path, first.path);
  assert.deepEqual(Buffer.from(await (await http(downloadPath, ownerA)).arrayBuffer()), screenshot);
  await writeFile(join(process.env.P1_DATA_DIR, "files", ownerA.workspace, first.path), Buffer.from(await png.arrayBuffer()));
  assert.equal((await attach({ id, imageSources: [reference] }, [], 409)).error, "imageSourceChanged");
  await unlink(join(process.env.P1_DATA_DIR, "files", ownerA.workspace, first.path));
  const [history] = await attach({ id, imageSources: [{ kind: "history", id: first.id }] });
  assert.deepEqual(Buffer.from(await (await http("/api/workbench/chat-images/" + history.id, ownerA)).arrayBuffer()), screenshot);
  await http(downloadPath, { ...ownerA, expect: 404 });
  await attach({ imageSources: [{ kind: "history", id: first.id }] }, [], 404);
  let projectChat;
  const totalObjects = (await readdir(archive)).length;
  for (const git of [false, true]) {
    const area = await json("/api/projects", { ...ownerA, expect: 201,
      data: { name: "Image files", git, files: [{ path: "design/readme.txt", content: "design" }] } });
    const chat = randomUUID();
    if (!git) projectChat = chat;
    const selection = { id: chat, projectId: area.id };
    assert.equal((await attach({ ...selection, workDir: "design" }, [full], 400)).error, "invalidProjectPath");
    const [item] = await attach(selection, [full]);
    assert.equal(item.scope, "project");
    assert.match(item.path, /^uploads\/\d{4}-\d\d-\d\d\/clipboard.png$/);
    const base = "/api/projects/" + area.id;
    const fileUrl = base + "/download?path=" + encodeURIComponent(item.path);
    const read = await http(fileUrl + "&session=" + chat, ownerA);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), screenshot);
    await http(fileUrl + "&session=" + chat, { ...ownerB, expect: 404 });
    const source = { kind: "project", projectId: area.id, path: item.path, sha256: read.headers.get("X-Image-SHA256") };
    const [reused] = await attach({ ...selection, imageSources: [source] });
    assert.equal(reused.path, item.path);
    assert.equal((await json(base + "?session=" + chat, ownerA)).files.length, 2);
    await attach({ projectId: project.id, imageSources: [source] }, [], 404);
    if (git) {
      await http(fileUrl, { ...ownerA, expect: 404 });
      const preview = await json(base + "/merge/preview", { ...ownerA, data: { session: chat } });
      assert.match(preview.diff, /Binary files/);
      await json(base + "/merge/confirm", { ...ownerA, data: { session: chat, token: preview.token } });
    }
    assert.deepEqual(Buffer.from(await (await http(fileUrl, ownerA)).arrayBuffer()), screenshot);
    const [shared] = await attach({ projectId: area.id, imageSources: [source] });
    assert.equal(shared.path, item.path);
  }
  assert.equal((await readdir(archive)).length, totalObjects);
  console.log("W5 verified workspace and project uploads, immutable reuse, Git review and cross-chat access");
  if (process.env.P5_TEST_CHROME) {
    // An old answer used a link relative to a subdirectory mounted at /work.
    await fixtureDb.query(`UPDATE p1_runs SET legacy_link_base='design', answer='[Readme](/work/readme.txt)'
      WHERE id=(SELECT id FROM p1_runs WHERE session_id=$1 ORDER BY created_at LIMIT 1)`, [projectChat]);
    await cancel(await verifyImageBrowser(id, ownerCookie, projectChat));
  }
  console.log("W5 PNG/JPEG upload, private preview, model gating and idempotent attachment binding passed");
}
