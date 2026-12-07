/**
 * Pure helpers for the tools a task's harness session called (D-37) and
 * whether a dynamic or catalog agent kept to its advisory tools list. Counts
 * cover every attempt of a task, because retries reuse the session. Kept
 * free of React so they are unit-tested.
 */
import {
  HARNESS_INTERNAL_TOOLS,
  normalizeToolName,
  type ToolCallCount,
} from '@agentic-platform/plan-schema';
import type { WorkerKind } from './dynamicAgents';

/** Whether the tools an agent called stayed inside its tools list. */
export type ToolAdherence =
  /** No record, or no tools list to compare with (system agents, no guidance). */
  | { kind: 'not-checked' }
  | { kind: 'within' }
  | { kind: 'outside'; tools: string[] };

/** "tavily_search 10, browser 5 (1 failed)", or what a missing or empty record means. */
export function toolCallsLabel(toolCalls: readonly ToolCallCount[] | undefined): string {
  if (toolCalls === undefined) {
    return 'not recorded';
  }
  if (toolCalls.length === 0) {
    return 'none';
  }
  return toolCalls
    .map((entry) => `${entry.name} ${entry.calls}${entry.errors > 0 ? ` (${entry.errors} failed)` : ''}`)
    .join(', ');
}

/**
 * Compare called tools with an agent's tools list. Gateway names are
 * compared without their `<Target>___` prefix, and harness-internal tools
 * (retrieve_context) are exempt. An empty list means "no tools", so any
 * other call is outside it; an absent list cannot be checked.
 */
export function toolAdherence(
  toolCalls: readonly ToolCallCount[] | undefined,
  toolsList: readonly string[] | undefined,
): ToolAdherence {
  if (toolCalls === undefined || toolsList === undefined) {
    return { kind: 'not-checked' };
  }
  const allowed = new Set(toolsList.map(normalizeToolName));
  const outside = [
    ...new Set(
      toolCalls
        .filter((entry) => entry.calls > 0)
        .map((entry) => normalizeToolName(entry.name))
        .filter((name) => !allowed.has(name) && !HARNESS_INTERNAL_TOOLS.includes(name)),
    ),
  ].sort();
  return outside.length > 0 ? { kind: 'outside', tools: outside } : { kind: 'within' };
}

/**
 * The tools list a task's worker is checked against: the run's own
 * definition for a dynamic agent, the catalog row for a catalog agent, and
 * none for a system agent.
 */
export function workerToolsList(
  kind: WorkerKind,
  worker: string,
  dynamicAgents: ReadonlyArray<{ name: string; tools?: string[] }> | undefined,
  catalog: ReadonlyArray<{ name: string; tools?: string[] }> | undefined,
): string[] | undefined {
  if (kind === 'dynamic') {
    return dynamicAgents?.find((agent) => agent.name === worker)?.tools;
  }
  if (kind === 'catalog') {
    return catalog?.find((row) => row.name === worker)?.tools;
  }
  return undefined;
}

/** Sum several tasks' counts per tool; undefined when none was recorded. */
export function mergeToolCalls(
  lists: ReadonlyArray<readonly ToolCallCount[] | undefined>,
): ToolCallCount[] | undefined {
  const recorded = lists.filter((list): list is readonly ToolCallCount[] => list !== undefined);
  if (recorded.length === 0) {
    return undefined;
  }
  const totals = new Map<string, ToolCallCount>();
  for (const entry of recorded.flat()) {
    const total = totals.get(entry.name) ?? { name: entry.name, calls: 0, errors: 0 };
    total.calls += entry.calls;
    total.errors += entry.errors;
    totals.set(entry.name, total);
  }
  return [...totals.values()].sort((a, b) => a.name.localeCompare(b.name));
}
