import { betterAuth } from "better-auth";
import { rawDatabase } from "../database/client.js";

let instance;

const defaultURL = "http://127.0.0.1:3000";

export function workbenchOrigins() {
  return [process.env.BETTER_AUTH_URL || defaultURL, process.env.WORKBENCH_ADDITIONAL_ORIGIN]
    .filter(Boolean).map((address) => new URL(address).origin);
}

export function createAuth({ provisioning = false, options = {} } = {}) {
  const trustedOrigins = workbenchOrigins();
  const [baseURL] = trustedOrigins;
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
  return betterAuth({
    appName: "Agent工作台",
    baseURL,
    trustedOrigins,
    secret,
    database: rawDatabase(),
    emailAndPassword: { enabled: true, disableSignUp: !provisioning, autoSignIn: false, minPasswordLength: 12 },
    ...options,
    advanced: { useSecureCookies: new URL(baseURL).protocol === "https:", ...options.advanced },
  });
}

export function authentication() {
  instance ??= createAuth();
  return instance;
}
