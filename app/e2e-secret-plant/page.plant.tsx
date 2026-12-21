/**
 * app/e2e-secret-plant/page.plant.tsx — the self-plant's RSC path: a Secret handed to a client
 * component as a prop (TASK-241, ADR-063; DESIGN 56g v2 §3.1)
 *
 * Test-only, as app/api/e2e-secret-plant/[path]/route.plant.ts: a page only in a build made with
 * E2E_SECRET_PLANT=1, answering only where the harness switches are allowed (else 404).
 *
 *   ?via=prop    the Secret itself as the prop: React refuses a class instance (the page fails),
 *                or the prop arrives as its JSON, "[redacted]";
 *   ?via=plain   through toClientPlain, the one way a server read reaches a client component's
 *                props: anything not a boolean or a finite number becomes null;
 *   ?via=throw   a server error whose message carries the Secret: the error page shows a digest.
 *
 * Round 3 (L4): generateMetadata is in metadata/page.plant.tsx and notFound() in
 * missing/page.plant.tsx, child segments of this one, each with its own path: Next streams a page's
 * metadata, so a page with generateMetadata answers 200 before its body fails, and a segment's
 * not-found page catches the notFound() of the segments below it.
 *
 * e2e/secret-plant.spec.ts asserts the marker itself never reaches the browser.
 */

import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Secret } from "@/platform/kernel/secret";
import { allowsHarnessSwitches } from "@/platform/providers/environment-contract";
import { toClientPlain } from "@/platform/security/client-plain";
import PlantShown from "./plant-shown.plant";

const MARKER = "e2e-secret-plant-7c41d9a2f0b84e6d93a5c8b1e2f40d6a";

export default async function SecretPlantPage({
  searchParams,
}: {
  searchParams: Promise<{ via?: string }>;
}) {
  await connection();
  if (!allowsHarnessSwitches()) notFound();
  const marker = Secret.of(MARKER);
  const { via } = await searchParams;
  if (via === "throw") throw new Error(`plant ${marker}`);
  const props =
    via === "plain"
      ? toClientPlain({ marker: marker as unknown }, ["marker"])
      : { marker: marker as unknown };
  return <PlantShown {...props} />;
}
