import { database } from "../../database/client.js";
import { RequestError, uuid } from "../request.js";

export async function decideApproval(runId, input) {
  if (!uuid.test(input?.id ?? "") || !["approve", "reject"].includes(input?.decision)) {
    throw new RequestError("invalidMessage", 400);
  }
  const { rows: [{ decided }] } = await database().query(
    "SELECT workbench_scope.decide_approval($1,$2,$3) AS decided", [runId, input.id, input.decision]);
  if (!decided) throw new RequestError("approvalUnavailable", 409);
}
