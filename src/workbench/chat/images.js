import sharp from "sharp";
import { database } from "../../database/client.js";
import { imageHash, originalBytes, planImageFiles } from "./image-files.js";
import { readProjectBytes } from "../projects/files.js";
import { downloadWorkspaceFile } from "../workspaces/files.js";
import { RequestError, uuid } from "../request.js";
import { chatImageTypes, imageFileName, maxChatImageBytes, maxChatImages, maxChatImageTotalBytes } from "./image-limits.js";

const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpegHeader = Buffer.from([255, 216, 255]);
const maxImagePixels = 32 * 1024 * 1024;
const openImage = (bytes) => sharp(bytes, { limitInputPixels: maxImagePixels }).autoOrient();

function actualMimeType(bytes) {
  if (bytes.subarray(0, pngHeader.length).equals(pngHeader)) return "image/png";
  if (bytes.subarray(0, jpegHeader.length).equals(jpegHeader)) return "image/jpeg";
  throw new RequestError("invalidChatImage", 400);
}

export async function validateChatImages(files) {
  if (files.length > maxChatImages) throw new RequestError("tooManyChatImages", 400);
  for (const file of files) {
    if (!(file instanceof File) || !file.size ||
        (file.type && file.type !== "application/octet-stream" && !chatImageTypes.includes(file.type))) {
      throw new RequestError("invalidChatImage", 400);
    }
    if (file.size > maxChatImageBytes) throw new RequestError("chatImageTooLarge", 413);
  }
  if (files.reduce((sum, file) => sum + file.size, 0) > maxChatImageTotalBytes) {
    throw new RequestError("chatImageTooLarge", 413);
  }

  const images = [];
  for (const file of files) {
    const input = Buffer.from(await file.arrayBuffer());
    const mimeType = actualMimeType(input);
    if (chatImageTypes.includes(file.type) && file.type !== mimeType) throw new RequestError("invalidChatImage", 400);
    try {
      // Force a full decode, keeping the original for private history and reuse.
      await openImage(input).resize(1, 1).toBuffer();
    } catch {
      throw new RequestError("invalidChatImage", 400);
    }
    const name = file.name.normalize("NFC").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 120) ||
      (mimeType === "image/png" ? "image.png" : "image.jpg");
    images.push({ name, mimeType, bytes: input });
  }
  return images;
}

// Null slots correspond to multipart uploads. References are resolved only after
// the session, project and workspace have been authorized and locked.
export function orderedImages(uploads, sources) {
  if (sources === undefined) return uploads;
  if (!Array.isArray(sources) || sources.length > maxChatImages ||
      sources.filter((source) => source === null).length !== uploads.length) {
    throw new RequestError("invalidChatImage", 400);
  }
  let index = 0;
  return sources.map((source) => source === null ? uploads[index++] : { source });
}

async function resolveImage(client, workspace, session, project, root, source) {
  if (source?.kind === "history" && uuid.test(source.id ?? "")) {
    const { rows: [row] } = await client.query(`
      SELECT i.* FROM p1_chat_images i JOIN p1_runs r ON r.id=i.run_id AND r.workspace_id=i.workspace_id
      WHERE i.workspace_id=$1 AND i.id=$2 AND r.session_id=$3`, [workspace, source.id, session]);
    if (!row) throw new RequestError("notFound", 404);
    return { name: row.name, bytes: await originalBytes(workspace, row), mimeType: row.mime_type,
      path: row.file_path, scope: row.file_scope };
  }
  const path = source?.path;
  if (typeof path !== "string" || !imageFileName(path) || !/^[a-f0-9]{64}$/.test(source.sha256)) {
    throw new RequestError("invalidChatImage", 400);
  }
  let bytes;
  if (source.kind === "project" && project && project.id === source.projectId) {
    bytes = await readProjectBytes(root, path, maxChatImageBytes);
  } else if (source.kind === "workspace") {
    bytes = await downloadWorkspaceFile(workspace, path);
  } else throw new RequestError("notFound", 404);
  if (imageHash(bytes) !== source.sha256) throw new RequestError("imageSourceChanged", 409);
  const [image] = await validateChatImages([new File([bytes], path.split("/").at(-1))]);
  return { ...image, path, scope: source.kind };
}

export async function planChatImages(client, workspace, session, project, root, images) {
  const resolved = [];
  let total = 0;
  for (const item of images) {
    const image = item.bytes ? { ...item, scope: project ? "project" : "workspace" }
      : await resolveImage(client, workspace, session, project, root, item.source);
    total += image.bytes.length;
    if (total > maxChatImageTotalBytes) throw new RequestError("chatImageTooLarge", 413);
    resolved.push(image);
  }
  const { rows: [{ date }] } = await client.query("SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS date");
  return planImageFiles(workspace, root, date, resolved);
}

export async function storeChatImages(client, workspaceId, runId, images) {
  for (const [index, image] of images.entries()) {
    await client.query(`
      INSERT INTO p1_chat_images(run_id, workspace_id, position, name, mime_type, sha256, byte_size, file_scope, file_path)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [runId, workspaceId, index + 1, image.name,
      image.mimeType, image.sha256, image.bytes.length, image.scope, image.path]);
  }
}

export async function readChatImage(workspaceId, id, thumbnail = false) {
  const { rows: [image] } = await database().query(`
    SELECT mime_type, sha256, byte_size FROM p1_chat_images WHERE workspace_id=$1 AND id=$2`, [workspaceId, id]);
  if (!image) throw new RequestError("notFound", 404);
  const original = await originalBytes(workspaceId, image);
  const bytes = thumbnail ? await openImage(original).resize(240, 200).webp().toBuffer() : original;
  return new Response(bytes, { headers: {
    "Content-Type": thumbnail ? "image/webp" : image.mime_type,
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  } });
}

export async function promptImages(client, workspaceId, runId) {
  const { rows } = await client.query(`
    SELECT mime_type, sha256, byte_size FROM p1_chat_images WHERE workspace_id=$1 AND run_id=$2 ORDER BY position`,
  [workspaceId, runId]);
  // Only the normalized copy enters model traffic and the resumable Pi session.
  const result = [];
  for (const row of rows) {
    const original = await originalBytes(workspaceId, row);
    const image = openImage(original).resize(3072, 3072, { fit: "inside", withoutEnlargement: true });
    let mimeType = row.mime_type;
    let bytes = await (mimeType === "image/png" ? image.png() : image.jpeg({ quality: 90 })).toBuffer();
    if (bytes.length > 2 * 1024 * 1024) {
      mimeType = "image/jpeg";
      bytes = await openImage(original).resize(2048, 2048, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "white" }).jpeg({ quality: 85 }).toBuffer();
    }
    result.push({ type: "image", mimeType, data: bytes.toString("base64") });
  }
  return result;
}
