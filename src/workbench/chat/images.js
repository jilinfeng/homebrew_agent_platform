import sharp from "sharp";
import { database } from "../../database/client.js";
import { allowGrowth, lockStorage } from "../../resources/storage.js";
import { RequestError } from "../request.js";
import { chatImageTypes, maxChatImageBytes, maxChatImages, maxChatImageTotalBytes } from "./image-limits.js";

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

export async function storeChatImages(client, workspaceId, runId, images, imageBytes) {
  const limit = await lockStorage(client, workspaceId);
  await allowGrowth(workspaceId, limit, imageBytes);
  for (const [index, { name, mimeType, bytes }] of images.entries()) {
    await client.query(`
      INSERT INTO p1_chat_images(run_id, workspace_id, position, name, mime_type, bytes)
      VALUES ($1, $2, $3, $4, $5, $6)`, [runId, workspaceId, index + 1, name, mimeType, bytes]);
  }
}

export async function readChatImage(workspaceId, id, thumbnail = false) {
  const { rows: [image] } = await database().query(`
    SELECT mime_type, bytes FROM p1_chat_images WHERE workspace_id=$1 AND id=$2`, [workspaceId, id]);
  if (!image) throw new RequestError("notFound", 404);
  const bytes = thumbnail ? await openImage(image.bytes).resize(240, 200).webp().toBuffer() : image.bytes;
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
    SELECT mime_type, bytes FROM p1_chat_images WHERE workspace_id=$1 AND run_id=$2 ORDER BY position`,
  [workspaceId, runId]);
  // Only the normalized copy enters model traffic and the resumable Pi session.
  const result = [];
  for (const row of rows) {
    const image = openImage(row.bytes).resize(3072, 3072, { fit: "inside", withoutEnlargement: true });
    let mimeType = row.mime_type;
    let bytes = await (mimeType === "image/png" ? image.png() : image.jpeg({ quality: 90 })).toBuffer();
    if (bytes.length > 2 * 1024 * 1024) {
      mimeType = "image/jpeg";
      bytes = await openImage(row.bytes).resize(2048, 2048, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "white" }).jpeg({ quality: 85 }).toBuffer();
    }
    result.push({ type: "image", mimeType, data: bytes.toString("base64") });
  }
  return result;
}
