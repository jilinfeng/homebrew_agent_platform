import { authentication } from "../../../../src/p1/auth.js";

export const runtime = "nodejs";

export function GET(request) {
  return authentication().handler(request);
}

export function POST(request) {
  return authentication().handler(request);
}
