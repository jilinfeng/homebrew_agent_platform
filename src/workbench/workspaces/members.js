import { database, withDatabaseScope } from "../../database/client.js";
import { RequestError, uuid } from "../request.js";

export function visibleWorkspaces(userId) {
  return withDatabaseScope({ userId }, async () => {
    await database().query("SELECT workbench_scope.personal()");
    const { rows } = await database().query("SELECT * FROM workbench_scope.workspaces()");
    return rows;
  });
}

export function resolveWorkspace(userId, requested, resource) {
  return withDatabaseScope({ userId }, async () => {
    if (requested !== null && !uuid.test(requested)) throw new RequestError("notFound", 404);
    if (!requested && resource) {
      if (!uuid.test(resource[1] ?? "")) throw new RequestError("notFound", 404);
      const { rows: [{ id }] } = await database().query(
        "SELECT workbench_scope.resource_workspace($1, $2) AS id", resource,
      );
      if (!id) throw new RequestError("notFound", 404);
      requested = id;
    }
    if (!requested) await database().query("SELECT workbench_scope.personal()");
    const { rows: [workspace] } = await database().query(
      "SELECT * FROM workbench_scope.workspaces() WHERE $1::uuid IS NULL OR id = $1 ORDER BY personal DESC, name, id LIMIT 1", [requested],
    );
    if (!workspace) throw new RequestError("notFound", 404);
    return { userId, workspaceId: workspace.id, tenantId: workspace.tenantId, role: workspace.role, personal: workspace.personal };
  });
}

export async function listMembers() {
  const { rows } = await database().query("SELECT * FROM workbench_scope.members()");
  return rows;
}

export async function changeMember(input) {
  const { email, action } = input ?? {};
  if (typeof email !== "string" || email.length > 254 || !email.includes("@") ||
      !["member", "admin", "remove", "transfer"].includes(action)) {
    throw new RequestError("invalidMember", 400);
  }
  const { rows: [{ changed }] } = await database().query(
    "SELECT workbench_scope.change_member($1, $2) AS changed", [email.trim().toLowerCase(), action],
  );
  if (!changed) throw new RequestError("notFound", 404);
  return { ok: true };
}

export function automationRole(scope) {
  return scope.role === "owner" || scope.role === "admin";
}
