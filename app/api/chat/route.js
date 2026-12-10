import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createWorker, modelProfile } from "../../../src/worker.js";
import { brandName, defaultLocale, isLocale } from "../../i18n.js";

export const runtime = "nodejs";

const conversationId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const activeRuns = new Set();
const encoder = new TextEncoder();

export async function POST(request) {
  const origin = request.headers.get("origin");
  const target = request.headers.get("host");
  if (origin && ![`http://${target}`, `https://${target}`].includes(origin)) {
    return Response.json({ error: "badOrigin" }, { status: 403 });
  }
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return Response.json({ error: "invalidFormat" }, { status: 415 });
  }
  const input = await request.json().catch(() => null);
  const text = typeof input?.prompt === "string" ? input.prompt.trim() : "";
  const locale = input?.locale ?? defaultLocale;
  if (typeof input?.id !== "string" || !conversationId.test(input.id) || !text || text.length > 12000 || !isLocale(locale)) {
    return Response.json({ error: "invalidMessage" }, { status: 400 });
  }
  if (activeRuns.has(input.id)) {
    return Response.json({ error: "busy" }, { status: 409 });
  }

  const dataDir = resolve(/* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data");
  const runDir = join(/* turbopackIgnore: true */ dataDir, input.id);
  activeRuns.add(input.id);
  let session;
  let stopped = false;
  const stop = () => {
    stopped = true;
    void session?.abort().catch(() => {});
  };
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event) => {
        if (!stopped) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      let unsubscribe;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void session?.abort().catch(() => {});
      }, 120000);
      request.signal.addEventListener("abort", stop, { once: true });

      try {
        const worker = await createWorker({
          profile: modelProfile("qwen"),
          runDir,
          systemPrompt: locale === "en"
            ? `You are the local assistant in ${brandName}. Reply in English by default unless the user requests another language. Use Markdown where useful. Your only capability is conversation. Never claim to browse, access files, schedule tasks, or take external actions.`
            : `你是 ${brandName} 的本地助手。默认用简体中文回答，用户明确要求其他语言时遵从其要求。需要时使用 Markdown。当前仅支持对话。不要声称可以浏览网页、读写文件、设置定时任务或代替用户执行外部操作。`,
        });
        const sessionDir = join(runDir, "sessions");
        const existing = (await readdir(sessionDir)).filter((file) => file.endsWith(".jsonl")).sort().at(-1);
        ({ session } = await worker.openSession(existing ? join(sessionDir, existing) : undefined));
        if (stopped || request.signal.aborted) return;

        let stopReason;
        unsubscribe = session.subscribe((event) => {
          if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            send({ delta: event.assistantMessageEvent.delta });
          }
          if (event.type === "message_end" && event.message.role === "assistant") {
            stopReason = event.message.stopReason;
          }
        });
        await session.prompt(text, { expandPromptTemplates: false });
        await session.waitForIdle();
        if (timedOut) send({ error: "timeout" });
        else if (stopReason !== "stop") send({ error: "incomplete" });
        else send({ done: true });
      } catch {
        send({ error: "unavailable" });
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", stop);
        unsubscribe?.();
        session?.dispose();
        activeRuns.delete(input.id);
        if (!stopped) controller.close();
      }
    },
    cancel: stop,
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
