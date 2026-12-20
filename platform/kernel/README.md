# platform/kernel — Platform vocabulary

The dependency-free foundation. This module imports nothing from the platform; every other
module may import it. Twenty-four currently do (TASK-240).

## Why it exists

The action pipeline is shared machinery: both the session adapter (`app-framework`) and the
tool adapter (`agents`) execute through it, so it cannot live inside either without closing an
import cycle. A shared pipeline needs a shared vocabulary beneath it.

```
consumers (moderation, admin, input, social, and any consuming app)
     │
adapters — app-framework/session.ts · agents/runtime.ts
     │
action-pipeline
     │
kernel  ← imports nothing
```

## What is here

| File             | Contents                                                                                     |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `types.ts`       | The vocabulary: actions, risk, boundaries, trajectories, sessions, tools, proposals, effects |
| `state-store.ts` | The `ActivityStateStore` contract — registry slot #14, with its authoring checklist          |
| `singleton.ts`   | Process-wide singletons that survive the bundler (ADR-032)                                   |
| `identity.ts`    | Class identity that survives the bundler: `instanceof` and brands across copies (ADR-062)    |

## What a consumer reaches for

**Types**, for anything that touches an action or a trajectory:

```typescript
import type { ActionSpec, AgentIdentity, Step, StepBoundary } from "@/platform/kernel";
```

**`getSingleton` / `setSingleton`**, if you hold process-wide state of your own:

```typescript
import { getSingleton, setSingleton } from "@/platform/kernel";

const MY_KEY = "myapp.thing";
const readThing = () => getSingleton<Thing>(MY_KEY, () => new DefaultThing());
```

A `let` at module scope is **not** one value per process. Next bundles `instrumentation.ts`
and each route handler as separate entries, so a module imported by both is evaluated twice
and each copy gets its own state. That is not theoretical: it is why `initProviders()` once
registered every provider on a copy no request ever read, and every route silently ran
in-memory defaults regardless of configuration. `singleton.ts` explains the fix and why the
key must be a `Symbol.for`.

**`recogniseAcrossCopies`**, in the first static block of any class an `instanceof` checks:

```typescript
import { recogniseAcrossCopies } from "@/platform/kernel/identity";

export class ThingError extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.myapp.things.ThingError.v1");
  }
}
```

The same duplication gives each copy its own classes: an error thrown by a provider installed at
boot is the boot copy's, and a route's `instanceof` with its own copy's class is false. The key is
`datankare.<the file's directory, dotted>.<the class>.v<n>`. The mark goes on each copy's prototype
(the walk's slot) and, in a second slot, on the class (read only by its `Symbol.hasInstance`), so a
subclass's constructor is no instance of its base. The guard
(`__tests__/identity-across-copies.test.ts`) refuses a checked class without it, and lists every
private brand, registry (WeakMap, WeakSet, AsyncLocalStorage …) and module state in
`identity-register.json` with why it holds across copies; module state a second copy would split is
held by `getSingleton` (ADR-062 D6).

## Where the detail lives

The file headers, not here. `types.ts` carries the layering rationale and what came from
where; `state-store.ts` carries the state-provider authoring checklist including the
atomicity requirement; `singleton.ts` carries ADR-032 in full.

## ADRs

- **ADR-028** — application framework, and the `ActivityStateStore` contract
- **ADR-029** — agentic workflow framework; D2 is why this layer exists
- **ADR-032** — bundle-safe singletons
- **ADR-062** — class identity across module copies
