/**
 * platform/agents/tools.ts — Tool registry
 *
 * Register and look up typed tool definitions that agents can use.
 * Tools are versioned artifacts (P5) with explicit input/output schemas.
 *
 * P5: Versioned artifacts — tools are registered, not inline
 * P6: Structured outputs — schemas enforce contracts
 *
 * @module platform/agents
 */

import type { Tool } from "./types";
import { getSingleton } from "@/platform/kernel/singleton";

// ---------------------------------------------------------------------------
// Registry state
// ---------------------------------------------------------------------------

/**
 * The registered tools (one per process, ADR-032's registry, TASK-240 R2: instrumentation's module
 * copy and the routes' share it).
 */
const tools = getSingleton("platform.agents.tools", () => new Map<string, Tool>());

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * A tool's declaration as text: every field, its keys sorted, a function as its presence only. Two
 * module copies' literals of one tool give the same text; a different declaration under the same id
 * does not.
 */
function declaration(tool: Tool): string {
  return JSON.stringify(tool, (_key, value: unknown) => {
    if (typeof value === "function") return "[function]";
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
          a < b ? -1 : 1
        )
      );
    }
    return value;
  });
}

/**
 * Register a tool definition, idempotently by its id (ADR-062 D6).
 *
 * The registry is one per process, so a registration made at module load runs once for each module
 * copy the build makes (instrumentation's and each route layer's). The same declaration under a
 * held id is therefore taken as already registered, and the first definition is kept. A different
 * declaration under a held id throws: register tools at boot (`instrumentation.ts`), not at module
 * load.
 */
export function registerTool(tool: Tool): void {
  const held = tools.get(tool.id);
  if (held) {
    if (declaration(held) === declaration(tool)) return;
    throw new Error(
      `Tool ${tool.id} registered twice with different definitions: register tools at boot, not ` +
        `at module load (ADR-062 D6)`
    );
  }
  tools.set(tool.id, tool);
}

/**
 * Get a tool definition by ID.
 * Returns undefined if not registered.
 */
export function getTool(toolId: string): Tool | undefined {
  return tools.get(toolId);
}

/**
 * Check if a tool is registered.
 */
export function hasTool(toolId: string): boolean {
  return tools.has(toolId);
}

/**
 * List all registered tool IDs.
 */
export function listTools(): readonly string[] {
  return [...tools.keys()];
}

/**
 * Get tool definitions for a list of tool IDs.
 *
 * Throws on an unregistered ID (ADR-029 D1). A missing tool is a misconfiguration, and an
 * agent silently running with reduced capability is worse than an agent that refuses to
 * start: the first produces wrong answers indefinitely, the second produces one loud
 * failure at registration.
 *
 * The previous implementation skipped unknown IDs, and the docstring claimed it logged a
 * warning it never logged — the same fail-open shape as TASK-057.
 */
export function resolveTools(toolIds: readonly string[]): readonly Tool[] {
  const resolved: Tool[] = [];
  for (const id of toolIds) {
    const tool = tools.get(id);
    if (!tool) {
      throw new Error(`Tool not registered: ${id}`);
    }
    resolved.push(tool);
  }
  return resolved;
}

/**
 * Clear all registrations (testing only).
 */
export function resetToolRegistry(): void {
  tools.clear();
}
