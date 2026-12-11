import { setTimeout as delay } from "node:timers/promises";

export async function waitForSandbox(isReady, signal) {
  const deadline = performance.now() + 12000;
  for (;;) {
    signal.throwIfAborted();
    if (await isReady()) return true;
    if (performance.now() >= deadline) return false;
    await delay(250, undefined, { signal });
  }
}
