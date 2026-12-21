/**
 * app/e2e-secret-plant/metadata/page.plant.tsx — the self-plant's metadata path: generateMetadata
 * from a Secret (TASK-241 round 3, L4; test-only, compiled only with E2E_SECRET_PLANT=1, as
 * ../page.plant.tsx). The page's title, description and Open Graph title must carry "[redacted]",
 * never the marker (e2e/secret-plant.spec.ts).
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Secret } from "@/platform/kernel/secret";
import { allowsHarnessSwitches } from "@/platform/providers/environment-contract";

const MARKER = "e2e-secret-plant-7c41d9a2f0b84e6d93a5c8b1e2f40d6a";

export async function generateMetadata(): Promise<Metadata> {
  const marker = Secret.of(MARKER);
  return {
    title: `plant ${marker}`,
    description: marker as unknown as string,
    openGraph: { title: `${marker}` },
  };
}

export default async function SecretPlantMetadata() {
  await connection();
  if (!allowsHarnessSwitches()) notFound();
  return <output data-testid="secret-plant-metadata" />;
}
