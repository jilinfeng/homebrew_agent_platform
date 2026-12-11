import { writeFileSync, renameSync } from "node:fs";
import { fixedCases, suiteVersion } from "../src/admin/evaluation-suite.js";

const file = process.env.WORKBENCH_EVALUATION_REPORT;
const report = {
  version: suiteVersion,
  mode: process.env.P5_CHAT_SANDBOX === "1" ? "linux-sandbox" : "stub-sandbox",
  cases: Object.keys(fixedCases).map((id) => ({ id, status: "pending", runId: null })),
};

function save() {
  if (!file) return;
  const temporary = file + ".tmp";
  writeFileSync(temporary, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, file);
}

export function recordCase(id, status) {
  const entry = report.cases.find((item) => item.id === id);
  entry.status = status;
  save();
}

export async function evaluate(id, operation) {
  const entry = report.cases.find((item) => item.id === id);
  try {
    const result = await operation((runId) => { entry.runId = runId; });
    recordCase(id, "passed");
    return result;
  } catch (error) {
    recordCase(id, "failed");
    throw error;
  }
}

save();
