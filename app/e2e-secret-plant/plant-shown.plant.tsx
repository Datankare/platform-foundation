"use client";

/**
 * app/e2e-secret-plant/plant-shown.plant.tsx — the client component the self-plant's page hands a
 * Secret to (TASK-241; test-only, imported only by page.plant.tsx). Holds what it was given in an
 * attribute, as data (no screen text): the spec reads it from the page.
 */

export default function PlantShown({ marker }: { marker?: unknown }) {
  return (
    <output data-testid="secret-plant" data-marker={JSON.stringify(marker ?? null)} />
  );
}
