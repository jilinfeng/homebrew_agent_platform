import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.getuid(), 1000);

if (process.argv[2] === "timeout") {
  const child = spawn("/bin/sleep", ["120"], { detached: true, stdio: "ignore" });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  process.stdout.write("child-started\n");
  await delay(120000);
} else {
  assert.equal(readFileSync("/input/text.txt", "utf8"), "隔离检查\n");
  writeFileSync("/tmp/output.txt", "output-ok");
  assert.equal(readFileSync("/tmp/output.txt", "utf8"), "output-ok");
  assert.throws(() => writeFileSync("/input/text.txt", "changed"), { code: "EROFS" });
  for (const path of ["/outside/marker.txt", "/input/escape"]) {
    assert.throws(() => readFileSync(path), { code: "ENOENT" });
  }
  assert.deepEqual(Object.keys(networkInterfaces()).filter((name) => name !== "lo"), []);
  await assert.rejects(new Resolver({ timeout: 500, tries: 1 }).resolve4("example.com"));
  process.stdout.write("isolation-ok\n");
}
