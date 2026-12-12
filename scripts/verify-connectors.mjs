import assert from "node:assert/strict";
import { withChrome } from "./chrome-session.mjs";

export async function verifyConnectors() {
  await withChrome(process.env.P5_TEST_URL, async ({ signIn, wait, evaluate, call }) => {
    await signIn("a");
    const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const visible = (selector) => wait(() => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), selector);
    const resize = (width) => call("Emulation.setDeviceMetricsOverride", { width, height: 820, deviceScaleFactor: 1, mobile: width < 740 });
    const fits = async () => assert.ok(await evaluate(`[".automation-view",".connector-surface"].every((selector) => {
      const el = document.querySelector(selector);
      return el.scrollWidth <= el.clientWidth;
    })`));
    const connectors = async () => {
      await evaluate(`Array.from(document.querySelectorAll(".feature-link")).find(b => /能力中心|Capability Center/.test(b.textContent)).click()`);
      await visible(".capability-nav");
      await click(".capability-nav button:nth-child(2)");
      await visible(".connector-open");
    };
    await visible(".composer textarea");
    await resize(390);
    await connectors();
    await visible(".connector-use");
    await fits();
    await click(".connector-open");
    await visible(".connector-details");
    // Simulate only the test response. Never send fixture credentials to Context7.
    await evaluate(`(() => {
      const original = window.fetch;
      let attempt = 0;
      window.fetch = (url, init) => url === "/api/capabilities/context7/check"
        ? Promise.resolve(++attempt === 1 ? Response.json({ error: "connectionFailed" }, { status: 502 }) : Response.json({}))
        : original(url, init);
    })()`);
    await click(".connector-test");
    await visible('.connector-status[data-state="failed"]');
    assert.equal(await evaluate('document.querySelectorAll("button.connector-example").length'), 0);
    await click(".connector-test");
    await visible('.connector-status[data-state="verified"]');
    assert.equal(await evaluate('document.querySelector(".connector-details details").open'), false);
    await click(".connector-details summary");
    assert.ok(await evaluate('document.querySelector(".connector-details details").innerText.includes("query-docs")'));
    await resize(320);
    await fits();
    await resize(1280);
    await fits();
    await click(".connector-back");
    await visible(".connector-use");
    await click(".connector-use");
    await visible(".composer textarea");
    const first = await evaluate('document.querySelector(".composer textarea").value');
    assert.match(first, /Context7.*Next.js/);
    await connectors();
    await click(".connector-open");
    await visible("button.connector-example");
    await click("button.connector-example:last-child");
    await visible(".composer textarea");
    const draft = await evaluate('document.querySelector(".composer textarea").value');
    assert.ok(draft.startsWith(first) && draft.includes("FastAPI"));
    assert.equal(await evaluate('document.querySelectorAll(".chat-turn").length'), 0);
    await resize(390);
    await evaluate(`(() => {
      const original = window.fetch;
      window.fetch = (url, init) => url === "/api/capabilities/context7"
        ? Promise.resolve(Response.json({ status: "missing", enabled: false, tools: [] }))
        : original(url, init);
    })()`);
    await connectors();
    await visible('.connector-status[data-state="missing"]');
    await fits();
    await click(".connector-open");
    await visible(".connector-details");
    assert.equal(await evaluate('document.querySelectorAll(".connector-test,button.connector-example,.connector-details a").length'), 0);
    console.log("Capability Center cards, technical details, responsive layout and unsent drafts passed");
  });
}
