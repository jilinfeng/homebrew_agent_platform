import assert from "node:assert/strict";
import { withChrome } from "./chrome-session.mjs";

export async function verifySidebar() {
  await withChrome(process.env.P5_TEST_URL, async ({ signIn, wait, evaluate, call }) => {
    await signIn("a");
    await wait(() => evaluate('!!document.querySelector(".recent-item")'), "recent conversations");
    // Exercise an overflowing list without creating extra chats in the shared fixture.
    await evaluate(`{
      const item = document.querySelector(".recent-item");
      for (let i = 0; i < 40; i++) item.parentElement.append(item.cloneNode(true));
    }`);
    for (const [width, height] of [[1280, 800], [1024, 480], [390, 780]]) {
      const mobile = width < 740;
      await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
      if (mobile) {
        await evaluate('document.querySelector(".open-nav").click()');
        await wait(() => evaluate('!!document.querySelector(".sidebar.is-open")'), "open sidebar");
      }
      assert.equal(await evaluate(`(() => {
        const list = document.querySelector(".recents-list");
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const positions = () => [rect(".recents-label").top, rect(".sidebar-sign-out").bottom, rect(".composer").bottom];
        list.scrollTop = 0;
        const before = positions();
        list.scrollTop = list.scrollHeight;
        return list.clientHeight >= 36 && list.scrollTop > 0 &&
          rect(".recent-item:last-child").bottom <= rect(".recents-list").bottom + 1 &&
          rect(".recents-list").bottom <= rect(".sidebar-sign-out").top &&
          positions().every((value, i) => value === before[i] && value > 0 && value <= innerHeight);
      })()`), true, `Independent recent chat scrolling at ${width}x${height}`);
    }
    await evaluate('document.querySelector(".sidebar-sign-out").click()');
    await wait(() => evaluate('!!document.querySelector(".sign-in-form")'), "sign out from sidebar");
    console.log("Recent chat scrolling, fixed sidebar controls and sign-out passed");
  });
}
