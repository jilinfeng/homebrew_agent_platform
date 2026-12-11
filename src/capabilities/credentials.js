import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { RequestError } from "../workbench/request.js";

function key() {
  const secret = process.env.P3_CREDENTIAL_SECRET;
  if (!secret || secret.length < 32) throw new RequestError("credentialUnavailable", 503);
  return createHash("sha256").update(secret).digest();
}

export function encryptCredential(binding, value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), nonce);
  cipher.setAAD(Buffer.from(binding));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [nonce, cipher.getAuthTag(), data].map((part) => part.toString("base64url")).join(".");
}

export function decryptCredential(binding, value) {
  if (!value) return null;
  const [nonce, tag, data] = value.split(".").map((part) => Buffer.from(part, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", key(), nonce);
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
