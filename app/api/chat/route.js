import { createRun } from "../../../src/workbench/chat/chats.js";
import { orderedImages, validateChatImages } from "../../../src/workbench/chat/images.js";
import { maxChatImageTotalBytes } from "../../../src/workbench/chat/image-limits.js";
import { models, supportsImageInput, thinkingLevels } from "../../../src/agent-runtime/model-options.js";
import { RequestError, uuid } from "../../../src/workbench/request.js";
import { json, readRequestBody, requestJson, workbenchHandler } from "../../../src/workbench/http.js";
import { defaultLocale, isLocale } from "../../i18n.js";
import { runtimeConfig } from "../../../src/config/runtime.js";

export const runtime = "nodejs";

async function chatSubmission(request) {
  const contentType = request.headers.get("content-type");
  if (contentType?.split(";")[0].trim() !== "multipart/form-data") {
    return { input: await requestJson(request), files: [] };
  }
  const body = await readRequestBody(request, maxChatImageTotalBytes + 128 * 1024);
  try {
    const form = await new Response(body, { headers: { "Content-Type": contentType } }).formData();
    const message = form.get("message");
    if (typeof message !== "string" || form.getAll("message").length !== 1) throw new Error("Invalid message");
    return { input: JSON.parse(message), files: form.getAll("images") };
  } catch {
    throw new RequestError("invalidFormat", 400);
  }
}

export const POST = workbenchHandler(async (request, workspaceId) => {
  const { input, files } = await chatSubmission(request);
  const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
  const sources = input?.imageSources;
  const withImages = files.length || (Array.isArray(sources) && sources.length);
  const locale = input?.locale ?? defaultLocale;
  const model = input?.model ?? (await runtimeConfig()).defaultModel;
  if (typeof input?.id !== "string" || !uuid.test(input.id) ||
      typeof input?.runId !== "string" || !uuid.test(input.runId) ||
      (!prompt && !withImages) || prompt.length > 12000 || !isLocale(locale) || !models.includes(model) ||
      (input.projectId != null && (typeof input.projectId !== "string" || !uuid.test(input.projectId)))) {
    throw new RequestError("invalidMessage", 400);
  }
  if (input.thinkingLevel !== undefined && !thinkingLevels[model].includes(input.thinkingLevel)) {
    throw new RequestError("invalidThinking", 400);
  }
  if (withImages && !supportsImageInput(model)) throw new RequestError("imageModelRequired", 409);
  const images = orderedImages(await validateChatImages(files), sources);
  return json(await createRun(workspaceId, {
    id: input.id.toLowerCase(), runId: input.runId.toLowerCase(), model, prompt, locale,
    skillVersionId: input.skillVersionId, thinkingLevel: input.thinkingLevel,
    projectId: input.projectId?.toLowerCase() ?? null,
    temporary: input.temporary, workDir: input.workDir, artifactIds: input.artifactIds, approvalMode: input.approvalMode, images,
  }), 202);
}, { mutation: true });
