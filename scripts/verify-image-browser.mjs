import assert from "node:assert/strict";
import { withChrome } from "./chrome-session.mjs";

export async function verifyImageBrowser(chatId, ownerCookie, projectChat) {
  return withChrome(process.env.P5_TEST_URL, async ({ call, evaluate, wait }) => {
    const visible = (selector) => wait(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), selector);
    const click = async (selector) => {
      await visible(selector);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };
    // Reuse the suite's authenticated owner session in this disposable Chrome profile.
    const split = ownerCookie.indexOf("=");
    await call("Network.setCookie", { url: process.env.P5_TEST_URL, name: ownerCookie.slice(0, split),
      value: ownerCookie.slice(split + 1), path: "/", httpOnly: true });
    await call("Page.navigate", { url: process.env.P5_TEST_URL });
    await click('.topbar button[aria-label="工作区文件"]');
    const picker = ".file-picker input";
    await visible(picker);
    assert.equal(await evaluate('document.querySelector(".file-picker input").accept'), "");
    await click('.file-list button[aria-label="预览 截图 (1).PNG"]');
    await click('.image-controls .artifact-action:enabled');
    await visible(".composer .chat-image-thumbnail");
    await visible('.composer button[aria-label="选择模型 · DeepSeek Flash"]');
    assert.equal(await evaluate('document.querySelector(".composer-actions").innerText.includes("自动匹配")'), false);
    await click(".composer-add");
    await click('.artifact-picker:popover-open button[aria-label="指定技能"]');
    await click('.artifact-picker:popover-open .artifact-picker-results [aria-pressed="false"]');
    await click('.composer .artifact-chip[aria-label="自动匹配技能"]');
    await evaluate(`(async () => {
      const response = await fetch("/api/workbench/files?name=photo.jpeg");
      const transfer = new DataTransfer();
      transfer.items.add(new File([await response.blob()], "paste.jpg", { type: "image/jpeg" }));
      document.querySelector(".composer textarea").dispatchEvent(new ClipboardEvent("paste", {
        clipboardData: transfer, bubbles: true, cancelable: true,
      }));
    })()`);
    await click('.composer button[aria-label="预览 paste.jpg"]');
    await visible('.image-controls button[aria-label="放大"]:enabled');
    assert.equal(await evaluate('document.querySelector(".chat-image-preview").offsetWidth'), 390);
    await click('button[aria-label="上一张"]');
    await click('button[aria-label="原始尺寸"]:enabled');
    await wait(() => evaluate('document.querySelector(".image-controls output")?.textContent === "100%"'), "actual size");
    await click('button[aria-label="关闭图片预览"]');
    await click('.composer button[aria-label="移除 paste.jpg"]');
    await click('.composer button[aria-label^="选择模型"]');
    await click('.composer [popover]:popover-open [data-label="Qwen"]');
    await visible(".image-model-notice button");
    assert.equal(await evaluate('document.querySelector(".composer button[type=submit]").disabled'), true);
    await click(".image-model-notice button");
    await visible(".composer button[type=submit]:enabled");

    // Inspect the actual browser request and let the isolated server handle it.
    await evaluate(`(() => {
      const originalFetch = window.fetch;
      window.fetch = async (url, options) => {
        const response = await originalFetch(url, options);
        if (url === "/api/chat" && options?.body instanceof FormData) {
          window.imageSubmission = {
            count: options.body.getAll("images").length,
            message: JSON.parse(options.body.get("message")),
            status: response.status, result: await response.clone().json()
          };
        }
        return response;
      };
    })()`);
    await click('.composer button[type=submit]:enabled');
    const sent = await wait(() => evaluate("window.imageSubmission"), "workspace image reference");
    assert.equal(sent.status, 202);
    assert.equal(sent.count, 0);
    assert.ok(!Object.hasOwn(sent.message, "workDir"));
    const [reference] = sent.message.imageSources;
    assert.equal(reference.kind, "workspace");
    assert.equal(reference.path, "截图 (1).PNG");
    assert.match(reference.sha256, /^[0-9a-f]{64}$/);

    await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
    await call("Page.navigate", { url: process.env.P5_TEST_URL + "/?chat=" + chatId });
    await click('.user-turn button[aria-label="预览 clipboard.png"]');
    await wait(() => evaluate('document.querySelector(".image-stage img")?.naturalWidth === 1500'), "original image");
    assert.match(await evaluate('document.querySelector(".chat-image-preview .dialog-field strong").textContent'), /uploads\//);
    console.log("W5 mobile reference-only submission, paste, image controls, model switch and desktop history passed");
    await call("Page.navigate", { url: process.env.P5_TEST_URL + "/?chat=" + projectChat });
    await visible('.composer-location[title="Image files"]');
    await click('.topbar button[aria-label="文件与产物"]');
    const atFolder = (name) => wait(() => evaluate(`document.querySelector(".drawer-path strong")?.textContent === ${JSON.stringify(name)}`), name);
    const up = '.drawer-path [aria-label="返回上一级"]';
    await atFolder("Image files");
    assert.equal(await evaluate('document.body.innerText.includes("工作目录")'), false);
    assert.equal(await evaluate(`Boolean(document.querySelector('${up}'))`), false);
    await click(".drawer-tree li:last-child .drawer-entry");
    await atFolder("uploads");
    await click(".drawer-tree .drawer-entry");
    await visible(".drawer-path li:nth-child(3)");
    await click(".drawer-tree .drawer-entry");
    await wait(() => evaluate('document.querySelector(".project-image img")?.naturalWidth === 1500'), "nested image preview");
    await click(".drawer-content > button");
    await visible(".drawer-path li:nth-child(3)");
    await click(up);
    await atFolder("uploads");
    await click(".drawer-tabs button:last-child");
    await visible(".drawer-tabs button:last-child[aria-pressed=true]");
    await click(".drawer-tabs button:first-child");
    await atFolder("uploads");
    await click(".drawer-path li:first-child button");
    await atFolder("Image files");
    await click(".drawer-tree li:first-child .drawer-entry");
    await atFolder("design");
    await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
    await atFolder("Image files");
    await click(".assistant-answer .inline-file-link");
    await wait(() => evaluate('document.querySelector(".drawer-content .artifact-text")?.textContent === "design"'), "historical project link");
    await click(".drawer-content > button");
    await atFolder("design");
    console.log("Project file browsing, preview, up, tab switching, breadcrumbs, Escape and legacy links passed");
    return sent.result.runId;
  });
}
