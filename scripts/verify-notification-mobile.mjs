import assert from "node:assert/strict";
import { withChrome } from "./chrome-session.mjs";

export async function verifyNotificationMobile({ link, approval, denied }) {
  await withChrome(link, async ({ signIn, wait, evaluate }) => {
    if (denied) {
      await signIn("b");
      await wait(() => evaluate("document.querySelector('.storage-notice')?.textContent.includes('此通知链接不可访问')"),
        "foreign-account denial");
      assert.equal(await evaluate("document.querySelector('.tool-approval') === null"), true);
      await evaluate('document.querySelector(".open-nav").click()');
      await wait(() => evaluate('!!document.querySelector(".sidebar.is-open .sidebar-sign-out")'), "sidebar sign-out");
      await evaluate('document.querySelector(".sidebar-sign-out").click()');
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
  });
}
