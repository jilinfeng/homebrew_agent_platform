import assert from "node:assert/strict";
import { withChrome } from "./chrome-session.mjs";

export async function verifyImageBrowser(chatId, ownerCookie) {
  await withChrome(process.env.P5_TEST_URL, async ({ call, evaluate, wait }) => {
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

    await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
    await call("Page.navigate", { url: process.env.P5_TEST_URL + "/?chat=" + chatId });
    await click('.user-turn button[aria-label="预览 clipboard.png"]');
    await wait(() => evaluate('document.querySelector(".image-stage img")?.naturalWidth === 1500'), "original image");
    console.log("W5 mobile workspace attachment, paste, image controls, model switch and desktop history passed");
  });
}
