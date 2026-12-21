/**
 * app/e2e-secret-plant/missing/page.plant.tsx — the self-plant's not-found path: this page calls
 * notFound(), so the parent segment's not-found page (../not-found.plant.tsx) renders a Secret
 * (TASK-241 round 3, L4; test-only, compiled only with E2E_SECRET_PLANT=1, as ../page.plant.tsx).
 */

import { notFound } from "next/navigation";
import { connection } from "next/server";

export default async function SecretPlantMissing() {
  await connection();
  notFound();
}
