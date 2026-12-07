/**
 * Pure helpers for dynamic agents in the web app (D-34): which workers a
 * plan task may pick, how a worker name resolves, and the request bodies the
 * catalog routes expect. Kept free of React so they are unit-tested.
 */
import {
  RESERVED_AGENT_NAMES,
  type CatalogAgentRecord,
  type DynamicAgent,
  type PlanDocument,
} from '@agentic-platform/plan-schema';

export interface WorkerOption {
  label: string;
  value: string;
  description?: string;
}

/** Where a plan task's worker comes from. */
export type WorkerKind = 'dynamic' | 'catalog' | 'system';

/** Where a promotion copies its definition from (exactly one of planVersion/runId). */
export interface CatalogAgentSource {
  workflowId: string;
  agentName: string;
  planVersion?: number;
  runId?: string;
}

/** Body of PUT /settings/dynamic-agents/{name}. */
export interface CatalogAgentBody {
  prompt: string;
  description?: string;
  basedOn?: string;
  model?: string;
  tools?: string[];
  /** Present on edit/restore: the version the edit started from. */
  baseVersion?: number;
  /** 'active' restores a retired row (requires baseVersion). */
  status?: 'active';
  /** Present on promotion only. */
  source?: CatalogAgentSource;
}

/**
 * System workers a plan task (or the report) may target. Reserved agents
 * (planner, report_chat, dynamic_agent) have configs but are never workers.
 */
export function systemWorkerOptions(
  agents: ReadonlyArray<{ name: string; description?: string }>,
): WorkerOption[] {
  const reserved: readonly string[] = RESERVED_AGENT_NAMES;
  return agents
    .filter((agent) => !reserved.includes(agent.name))
    .map((agent) => ({
      label: agent.name,
      value: agent.name,
      ...(agent.description ? { description: agent.description } : {}),
    }));
}

/** Names of the catalog rows the planner and the interpreter resolve. */
export function activeCatalogNames(
  catalog: ReadonlyArray<Pick<CatalogAgentRecord, 'name' | 'status'>> | undefined,
): string[] {
  return (catalog ?? []).filter((row) => row.status === 'active').map((row) => row.name);
}

/**
 * Same order as resolvePlanAgent / PrepareTaskInput: inline, then system,
 * then catalog. An inline plan definition wins, then a system worker, then
 * an active catalog agent; an unknown name is labelled a system worker.
 */
export function workerKind(
  plan: Pick<PlanDocument, 'dynamicAgents'> | null | undefined,
  worker: string,
  systemNames: Iterable<string>,
  catalogNames: Iterable<string>,
): WorkerKind {
  if (plan?.dynamicAgents?.some((agent) => agent.name === worker)) {
    return 'dynamic';
  }
  for (const name of systemNames) {
    if (name === worker) {
      return 'system';
    }
  }
  for (const name of catalogNames) {
    if (name === worker) {
      return 'catalog';
    }
  }
  return 'system';
}

/** True when any task of the plan runs on `name`. */
export function isAgentUsed(plan: Pick<PlanDocument, 'tasks'>, name: string): boolean {
  return plan.tasks.some((task) => task.worker === name);
}

/** "a, b" for a tools list, or what its absence or emptiness means. */
export function toolGuidanceLabel(tools: readonly string[] | undefined): string {
  if (tools === undefined) {
    return 'no tool guidance';
  }
  return tools.length > 0 ? tools.join(', ') : 'no tools';
}

/**
 * Tools multiselect placeholder. Cloudscape shows it in the trigger even
 * while tokens are selected below, so it must not describe the selection.
 */
export const TOOLS_PLACEHOLDER = 'Choose tools';

/** Tools field description: the advisory note plus what the current list means. */
export function toolsFieldDescription(tools: readonly string[] | undefined): string {
  const base = 'Guidance for the agent; the harness can reach every tool.';
  if (tools === undefined) {
    return `${base} None chosen yet: the agent gets no tool guidance and picks its own tools.`;
  }
  return tools.length > 0
    ? `${base} Leave it empty for an agent that works from its inputs only.`
    : `${base} None chosen: the agent works from its inputs only.`;
}

/** Tool options for a dynamic agent, keeping stale selections visible and removable. */
export function dynamicToolOptions(
  available: readonly string[],
  selected: readonly string[] | undefined,
): WorkerOption[] {
  return [
    ...available.map((tool) => ({ label: tool, value: tool })),
    ...(selected ?? [])
      .filter((tool) => !available.includes(tool))
      .map((tool) => ({ label: `${tool} (not available to dynamic agents)`, value: tool })),
  ];
}

/** The definition fields of a catalog PUT body; blank optional fields are omitted. */
export function catalogAgentBody(
  def: Pick<DynamicAgent, 'prompt' | 'description' | 'basedOn' | 'model' | 'tools'>,
): CatalogAgentBody {
  const model = def.model?.trim();
  return {
    prompt: def.prompt,
    ...(def.description?.trim() ? { description: def.description } : {}),
    ...(def.basedOn ? { basedOn: def.basedOn } : {}),
    ...(model ? { model } : {}),
    ...(def.tools !== undefined ? { tools: [...def.tools] } : {}),
  };
}

/** PUT body that promotes a plan's dynamic agent into the catalog. */
export function promotionDraft(def: DynamicAgent, source: CatalogAgentSource): CatalogAgentBody {
  return {
    ...catalogAgentBody(def),
    source: {
      workflowId: source.workflowId,
      agentName: source.agentName,
      ...(source.planVersion !== undefined ? { planVersion: source.planVersion } : {}),
      ...(source.runId !== undefined ? { runId: source.runId } : {}),
    },
  };
}
