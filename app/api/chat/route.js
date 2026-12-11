import { createRun } from "../../../src/workbench/chat/chats.js";
import { models, thinkingLevels } from "../../../src/agent-runtime/model-options.js";
import { RequestError, uuid } from "../../../src/workbench/request.js";
import { json, requestJson, workbenchHandler } from "../../../src/workbench/http.js";
import { defaultLocale, isLocale } from "../../i18n.js";
import { runtimeConfig } from "../../../src/config/runtime.js";

export const runtime = "nodejs";

export const POST = workbenchHandler(async (request, workspaceId) => {
  const input = await requestJson(request);
  const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
  const locale = input?.locale ?? defaultLocale;
  const model = input?.model ?? (await runtimeConfig()).defaultModel;
  if (typeof input?.id !== "string" || !uuid.test(input.id) ||
      typeof input?.runId !== "string" || !uuid.test(input.runId) ||
      !prompt || prompt.length > 12000 || !isLocale(locale) || !models.includes(model) ||
      (input.projectId != null && (typeof input.projectId !== "string" || !uuid.test(input.projectId)))) {
    throw new RequestError("invalidMessage", 400);
  }
  if (input.thinkingLevel !== undefined && !thinkingLevels[model].includes(input.thinkingLevel)) {
    throw new RequestError("invalidThinking", 400);
  }
  return json(await createRun(workspaceId, {
    id: input.id.toLowerCase(), runId: input.runId.toLowerCase(), model, prompt, locale,
    skillVersionId: input.skillVersionId, thinkingLevel: input.thinkingLevel,
    projectId: input.projectId?.toLowerCase() ?? null,
    workDir: input.workDir, artifactIds: input.artifactIds, approvalMode: input.approvalMode,
  }), 202);
}, { mutation: true });
