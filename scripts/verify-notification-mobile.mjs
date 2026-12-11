import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function verifyNotificationMobile({ link, approval, denied }) {
  const profile = await mkdtemp(join(tmpdir(), "w4-mobile-"));
  const chrome = spawn(process.env.P5_TEST_CHROME, ["--headless", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  const exited = once(chrome, "exit").catch(() => {});
  let socket;
  async function wait(operation, description) {
    const deadline = performance.now() + 20000;
    do {
      if (chrome.exitCode != null) throw new Error("Chrome exited during the mobile test");
      const result = await operation();
      if (result) return result;
      await delay(120);
    } while (performance.now() < deadline);
    throw new Error(`Mobile notification test timed out: ${description}`);
  }

  try {
    const port = await wait(async () => (await readFile(join(profile, "DevToolsActivePort"), "utf8")
      .catch((error) => { if (error.code !== "ENOENT") throw error; return ""; })).split("\n")[0], "Chrome port");
    const [tab] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(tab.webSocketDebuggerUrl);
    await once(socket, "open");
    const pending = new Map();
    let id = 0;
    socket.addEventListener("message", ({ data }) => {
      const result = JSON.parse(data);
      const match = pending.get(result.id);
      if (match) {
        pending.delete(result.id);
        if (result.error) match.reject(new Error(result.error.message));
        else match.resolve(result.result);
      }
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => (await call("Runtime.evaluate", { expression, returnByValue: true,
      awaitPromise: true })).result.value;
    await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 780, deviceScaleFactor: 2, mobile: true });
    const open = () => call("Page.navigate", { url: link });
    const signIn = async (account, navigate = true) => {
      if (navigate) await open();
      await wait(() => evaluate("Boolean(document.querySelector('.sign-in-form input[name=email]'))"), "sign-in form");
      await evaluate(`(() => {
        const form = document.querySelector('.sign-in-form');
        form.elements.email.value = ${JSON.stringify(`owner-${account}@example.test`)};
        form.elements.password.value = ${JSON.stringify(process.env.P5_TEST_ACCOUNT_PASSWORD)};
        form.requestSubmit();
      })()`);
    };

    if (denied) {
      await signIn("b");
      await wait(() => evaluate("document.querySelector('.storage-notice')?.textContent.includes('此通知链接不可访问')"),
        "foreign-account denial");
      assert.equal(await evaluate("document.querySelector('.tool-approval') === null"), true);
      await evaluate(`document.querySelector('button[aria-label="退出登录"]').click()`);
    }
    await signIn("a", !denied);
    if (approval) {
      await wait(() => evaluate(`(() => {
        const card = document.getElementById(${JSON.stringify(`approval-${approval}`)});
        const top = card?.getBoundingClientRect().top;
        return card?.querySelector('button') && top >= 0 && top < innerHeight && innerWidth === 390;
      })()`), "exact approval card in the mobile viewport");
    } else {
      await wait(() => evaluate("Boolean(document.querySelector('.automation-highlight a[download]'))"), "run artifact action");
    }
    console.log("W4 mobile viewport, sign-in return and scoped run details passed");
  } finally {
    socket?.close();
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill();
    await exited;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}
