import { API_BASE } from "@/lib/auth-config";

/**
 * The address in every announcement's List-Unsubscribe header
 * (services/api announcements.ts). Mail apps that offer their own
 * "Unsubscribe" button POST here (RFC 8058 one-click); we pass the token
 * to the API, which opts the customer out of announcements. Opening the
 * address in a browser lands on the /unsubscribe page instead.
 */

const token = (request: Request) => new URL(request.url).searchParams.get("token")?.trim() ?? "";

export async function POST(request: Request) {
  const t = token(request);
  if (!t || !API_BASE) return new Response("Bad request", { status: 400 });
  try {
    const res = await fetch(`${API_BASE}/v1/unsubscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: t }),
      signal: AbortSignal.timeout(8_000),
    });
    return new Response(res.ok ? "Unsubscribed" : "Couldn't unsubscribe", { status: res.ok ? 200 : 400 });
  } catch {
    return new Response("Try again later", { status: 503 });
  }
}

export function GET(request: Request) {
  const url = new URL("/unsubscribe", request.url);
  const t = token(request);
  if (t) url.searchParams.set("token", t);
  return Response.redirect(url, 303);
}
