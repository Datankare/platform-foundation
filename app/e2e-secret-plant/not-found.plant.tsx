/**
 * app/e2e-secret-plant/not-found.plant.tsx — the self-plant's not-found path: the segment's
 * not-found page renders a Secret (TASK-241 round 3, L4; test-only, compiled only with
 * E2E_SECRET_PLANT=1, as page.plant.tsx). Shown when a page below it calls notFound()
 * (missing/page.plant.tsx): the spec asserts the page carries "[redacted]" and never the marker.
 */

import { Secret } from "@/platform/kernel/secret";

const MARKER = "e2e-secret-plant-7c41d9a2f0b84e6d93a5c8b1e2f40d6a";

export default function SecretPlantNotFound() {
  return (
    <output data-testid="secret-plant-not-found" data-marker={`${Secret.of(MARKER)}`} />
  );
}
