import { adminAuth } from "../../../../../src/admin/auth.js";

export const runtime = "nodejs";

export async function POST(request, { params }) {
  const { all } = await params;
  const path = all.join("/");
  if (path === "sign-in/email" || path === "sign-out") return adminAuth().handler(request);
  return new Response(null, { status: 404 });
}
