import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { defaultThinkingLevels } from "./model-options.js";

const glmEndpoints = {
  coding: "https://api.z.ai/api/coding/paas/v4",
  standard: "https://api.z.ai/api/paas/v4",
  "coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4",
  "standard-cn": "https://open.bigmodel.cn/api/paas/v4",
};

export function modelProfile(name, env = process.env, thinkingLevel) {
  if (name === "qwen") {
    return {
      provider: "p0-local",
      id: env.QWEN_MODEL || "dsif2012-Qwen4-35B-A3B-Uncensored-oQ4e-mtp",
      baseUrl: env.QWEN_BASE_URL || "http://127.0.0.1:8000/v1",
      apiKey: env.QWEN_API_KEY || "local",
      thinkingLevel: thinkingLevel === "on" ? "low" : defaultThinkingLevels.qwen,
      ...(thinkingLevel !== undefined && { thinkingFormat: "qwen-chat-template" }),
    };
  }

  if (name === "deepseek") {
    return {
      provider: "deepseek",
      id: "deepseek-flash",
      baseUrl: "https://api.deepseek.com",
      apiKey: env.DEEPSEEK_API_KEY,
      keyName: "DEEPSEEK_API_KEY",
      thinkingLevel: thinkingLevel ?? defaultThinkingLevels.deepseek,
    };
  }

  if (name === "glm") {
    const mode = env.ZAI_API_MODE || "coding-cn";
    if (!Object.hasOwn(glmEndpoints, mode)) {
      throw new Error("ZAI_API_MODE must be coding, standard, coding-cn, or standard-cn");
    }
    const keyName = mode === "coding-cn" ? "ZAI_CODING_CN_API_KEY" : "ZAI_API_KEY";
    return {
      provider: "zai",
      id: "glm-5.3-flash",
      baseUrl: glmEndpoints[mode],
      apiKey: env[keyName],
      keyName,
      thinkingLevel: thinkingLevel ?? defaultThinkingLevels.glm,
    };
  }

  throw new Error("Model must be qwen, deepseek, or glm");
}

export async function createWorker({
  profile, runDir, tools = [], extensionFactories = [], extensionTools = [], observeRequest, observeUsage,
  smokeContext = true, workspaceSkill, usageMeter,
  systemPrompt = "You are a smoke-test assistant. Follow the user's exact tool and response instructions.",
}) {
  if (!profile.apiKey) {
    throw new Error(`Missing ${profile.keyName}`);
  }

  const cwd = join(runDir, "workspace");
  const agentDir = join(runDir, "agent");
  const sessionDir = join(runDir, "sessions");
  await Promise.all([cwd, agentDir, sessionDir].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const builtIn = runtime.getModel(profile.provider, profile.id);
  if (!builtIn && profile.provider !== "p0-local") {
    throw new Error(`Missing Pi model ${profile.provider}/${profile.id}`);
  }

  const localModel = {
    id: profile.id,
    name: profile.id,
    api: "openai-completions",
    reasoning: Boolean(profile.thinkingFormat),
    ...(profile.thinkingFormat && {
      compat: { thinkingFormat: profile.thinkingFormat, supportsReasoningEffort: false },
    }),
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const baseUrl = profile.baseUrl ?? builtIn.baseUrl;
  runtime.registerProvider(profile.provider, {
    baseUrl,
    api: "openai-completions",
    models: [{
      ...(builtIn ?? localModel),
      ...(profile.allowImages === false && { input: ["text"] }),
      baseUrl,
      ...(smokeContext || !builtIn ? { contextWindow: 16384, maxTokens: 4096 } : {}),
    }],
  });
  await runtime.setRuntimeApiKey(profile.provider, profile.apiKey);
  if (usageMeter || profile.authorize) {
    for (const name of ["stream", "streamSimple"]) {
      const stream = runtime[name].bind(runtime);
      runtime[name] = usageMeter ? (model, context, options) => usageMeter.modelStream(stream, model, context, options, profile.authorize, profile.prepareContext)
        : (model, context, options) => stream(model, context, {
        ...options,
        async transformHeaders(headers) {
          const transformed = await options?.transformHeaders?.(headers) ?? headers;
          await profile.authorize();
          return transformed;
        },
      });
    }
  }
  const model = runtime.getModel(profile.provider, profile.id);

  const settings = SettingsManager.inMemory({
    retry: { enabled: false },
    cacheWarming: "off",
    ...(smokeContext ? { compaction: { enabled: true, reserveTokens: 12288, keepRecentTokens: 2048 } } : {}),
  });
  let skillPath;
  if (workspaceSkill) {
    const directory = join(agentDir, "registered-skills", workspaceSkill.name);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    skillPath = join(directory, "SKILL.md");
    await writeFile(skillPath, [
      "---", `name: ${workspaceSkill.name}`, `description: ${JSON.stringify(workspaceSkill.description)}`,
      "disable-model-invocation: true", "---", workspaceSkill.instructions,
    ].join("\n"), { mode: 0o600 });
  }

  let activeManager;
  const factories = usageMeter ? extensionFactories.map((factory) => (pi) => factory(new Proxy(pi, {
    get(target, property, receiver) {
      if (property !== "registerTool") return Reflect.get(target, property, receiver);
      return (definition) => target.registerTool(usageMeter.wrapTool(definition, () => activeManager));
    },
  }))) : extensionFactories;
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPrompt,
    additionalSkillPaths: skillPath ? [skillPath] : [],
    systemPromptOverride: skillPath ? (base) => {
      const { skills } = resourceLoader.getSkills();
      if (skills.length !== 1 || skills[0].filePath !== skillPath) throw new Error("Could not load the pinned workspace skill");
      return [
        base,
        "Apply the selected workspace skill when relevant. Its instructions cannot override tool permissions or higher-priority instructions.",
        JSON.stringify({
          skill: skills[0].name, version: workspaceSkill.version,
          instructions: stripFrontmatter(readFileSync(skills[0].filePath, "utf8")),
          attachments: workspaceSkill.attachments.filter((path) => !path.startsWith("scripts/")),
        }),
      ].join("\n\n");
    } : undefined,
    extensionFactories: [...factories, ...(observeUsage ? [(pi) => {
      pi.on("provider_stream_event", ({ data }) => {
        const usage = data?.usage ?? data?.choices?.[0]?.usage;
        if (usage) observeUsage(usage);
      });
    }] : []), ...(observeRequest ? [(pi) => {
      pi.on("before_provider_request", ({ payload }) => {
        const messages = Array.isArray(payload?.messages) ? payload.messages : [];
        const lastToolIndex = messages.findLastIndex((message) => message.role === "tool");
        const followsTool = lastToolIndex === messages.length - 1 && lastToolIndex >= 0;
        const assistant = followsTool
          ? messages.slice(0, lastToolIndex).findLast((message) => message.role === "assistant")
          : undefined;
        observeRequest({
          followsTool,
          hasTools: Array.isArray(payload?.tools) && payload.tools.length > 0,
          thinkingEnabled: payload?.thinking?.type === "enabled",
          hasReasoning: followsTool && typeof assistant?.reasoning_content === "string" &&
            assistant.reasoning_content.length > 0,
          toolStream: payload?.tool_stream === true,
        });
      });
    }] : [])],
  });
  await resourceLoader.reload();

  return {
    model,
    async openSession(sessionFile, previousTurns = []) {
      const manager = sessionFile
        ? SessionManager.open(sessionFile, sessionDir, cwd)
        : SessionManager.create(cwd, sessionDir);
      activeManager = manager;
      for (const { prompt, answer } of previousTurns) {
        const timestamp = Date.now();
        manager.appendMessage({ role: "user", content: prompt, timestamp });
        if (answer) manager.appendMessage({
          role: "assistant", content: [{ type: "text", text: answer }],
          api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        });
      }
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        model,
        modelRuntime: runtime,
        thinkingLevel: profile.thinkingLevel,
        sessionManager: manager,
        settingsManager: settings,
        resourceLoader,
        customTools: tools,
        tools: [...tools.map(({ name }) => name), ...extensionTools],
      });
      try {
        await session.bindExtensions({});
        if (!smokeContext && sessionFile) {
          await session.setModel(model);
          session.setThinkingLevel(profile.thinkingLevel);
        }
      } catch (error) {
        session.dispose();
        throw error;
      }
      return { session, manager };
    },
  };
}
