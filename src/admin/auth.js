import { createAuth } from "../workbench/auth.js";

let instance;

export function createAdminAuth({ provisioning = false } = {}) {
  return createAuth({ provisioning, options: {
    appName: "Agent 管理端",
    basePath: "/api/admin/auth",
    user: { modelName: "admin_user" },
    account: { modelName: "admin_account" },
    session: { modelName: "admin_session" },
    verification: { modelName: "admin_verification" },
    rateLimit: { storage: "database", modelName: "admin_rate_limit" },
    advanced: { cookiePrefix: "workbench-admin" },
  } });
}

export function adminAuth() {
  instance ??= createAdminAuth();
  return instance;
}

export async function adminSession(headers) {
  const session = await adminAuth().api.getSession({ headers });
  if (!session?.user || !session.session) return null;
  return { token: session.session.token, email: session.user.email };
}
