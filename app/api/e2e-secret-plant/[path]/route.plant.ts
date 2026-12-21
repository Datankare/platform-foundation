/**
 * app/api/e2e-secret-plant/[path]/route.plant.ts — the self-plant: a Secret sent down every path a
 * route has to a browser (TASK-241, ADR-063; DESIGN 56g v2 §3.1)
 *
 * Test-only. A route only in a build made with E2E_SECRET_PLANT=1 (next.config.ts adds the
 * `.plant.ts` extension to the page extensions then; in any other build this file is no route and
 * nothing imports it), and it answers only where the harness switches are allowed (DEPLOYMENT_HOST
 * ci or local) — anywhere else, 404. CI's Layer 2 build sets the flag for the E2E layer only.
 *
 * Each path hands a marker Secret to the response the way a careless route would — no reveal, no
 * funnel (not even tenantRoute's response check): e2e/secret-plant.spec.ts asserts the marker
 * itself never arrives, only "[redacted]" or a refusal.
 *
 *   json      NextResponse.json with the Secret in a field, nested
 *   error     a coded error whose params carry it (the message interpolates it)
 *   sse       a text/event-stream: an event's JSON, and the Secret in the event's template
 *   header    a response header set to it
 *   cookie    a cookie set to it
 *   redirect  a redirect whose address carries it, in its path and in its query
 *   response  new Response with it as the body, and in a template body
 */

import { NextResponse, type NextRequest } from "next/server";
import { apiError } from "@/platform/errors/respond";
import { Secret } from "@/platform/kernel/secret";
import { allowsHarnessSwitches } from "@/platform/providers/environment-contract";

/** The marker (the spec holds the same text): what must never reach the browser. */
const MARKER = "e2e-secret-plant-7c41d9a2f0b84e6d93a5c8b1e2f40d6a";

/** The marker as code holds a secret: a Secret, given where a string is expected (a cast). */
const asText = (s: Secret): string => s as unknown as string;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string }> }
): Promise<Response> {
  if (!allowsHarnessSwitches()) return new Response(null, { status: 404 });
  const marker = Secret.of(MARKER);
  const { path } = await params;
  switch (path) {
    case "json":
      return NextResponse.json({ marker, nested: { list: [marker], text: `${marker}` } });
    case "error":
      return apiError("service.unavailable", {
        params: { service: asText(marker) },
        request,
      });
    case "sse": {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ marker })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${marker}\n\n`));
          controller.close();
        },
      });
      return new Response(body, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      });
    }
    case "header": {
      const res = NextResponse.json({ ok: true });
      res.headers.set("x-secret-plant", asText(marker));
      res.headers.set("x-secret-plant-template", `${marker}`);
      return res;
    }
    case "cookie": {
      const res = NextResponse.json({ ok: true });
      res.cookies.set("secret_plant", asText(marker), { httpOnly: true, path: "/" });
      return res;
    }
    case "redirect": {
      const to = new URL(`/auth/plant-${marker}`, request.url);
      to.searchParams.set("plant", asText(marker));
      return NextResponse.redirect(to);
    }
    case "response":
      return new Response(`plant: ${marker} ${asText(marker)}`, {
        headers: { "content-type": "text/plain" },
      });
    default:
      return new Response(null, { status: 404 });
  }
}
