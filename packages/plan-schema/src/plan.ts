/**
 * Plan document schema — the contract between the Planner harness and the
 * plan interpreter.
 */
import { z } from 'zod';
import {
  PlanCycleError,
  UnknownDependencyError,
  computeWaves,
} from './waves';

export const TASK_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const PLAN_MAX_TASKS = 25;

export const PlanTaskSchema = z.object({
  id: z
    .string()
    .regex(
      TASK_ID_PATTERN,
      'task id must be lowercase alphanumeric/underscore/hyphen and start with a letter',
    ),
  name: z.string().min(1).max(128),
  /** Worker harness key — must resolve to a registered worker. */
  worker: z.string().min(1).max(64),
  /** Narrows the worker's Cedar-bounded tool grant; never widens it. */
  allowedTools: z.array(z.string().min(1)).max(16).default([]),
  modelOverride: z.string().min(1).max(128).nullish(),
  prompt: z.string().min(1).max(20_000),
  dependsOn: z.array(z.string()).max(16).default([]),
});

export const PlanReportSchema = z.object({
  worker: z.string().min(1).max(64),
  format: z.enum(['markdown', 'json']).default('markdown'),
  instructions: z.string().min(1).max(20_000),
});

// ── Dynamic agents ─────────────────────────────────────────────────────────
/** The one pre-deployed harness every dynamic agent runs on. */
export const DYNAMIC_AGENT_NAME = 'dynamic_agent';

/**
 * The reserved harness that turns a finished report into a slide deck
 * outline (API deck job, D-39). Like report_chat, never a plan worker.
 */
export const DECK_GENERATOR_AGENT_NAME = 'deck_generator';

/** Agent names a dynamic agent may never take (platform agents). */
export const RESERVED_AGENT_NAMES = [
  'planner',
  'report_chat',
  DYNAMIC_AGENT_NAME,
  DECK_GENERATOR_AGENT_NAME,
] as const;

/** Worker-key shaped: snake_case, letter first, at most 40 characters. */
export const DYNAMIC_AGENT_NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

/** Same bound as a task prompt. */
export const DYNAMIC_AGENT_PROMPT_MAX = 20_000;

/** A plan may define as many dynamic agents as it may have tasks. */
export const MAX_DYNAMIC_AGENTS = PLAN_MAX_TASKS;

/** Bound on the composed per-invocation system prompt (envelope + base + prompt). */
export const DYNAMIC_SYSTEM_PROMPT_MAX = 50_000;

/**
 * A planner-defined agent: runs on the shared `dynamic_agent` harness with
 * its own system prompt (and optionally model) supplied per invocation.
 */
export const DynamicAgentSchema = z.object({
  name: z
    .string()
    .regex(
      DYNAMIC_AGENT_NAME_PATTERN,
      'dynamic agent name must be snake_case: a lowercase letter, then lowercase letters, digits or underscores, at most 40 characters',
    ),
  description: z.string().min(1).max(1_024).optional(),
  /** System agent this one specialises. */
  basedOn: z.string().min(1).max(64).optional(),
  /** A modelId from the model catalog. Absent = the dynamic_agent default. */
  model: z.string().min(1).max(128).optional(),
  /**
   * Tools this role should use, from the dynamic_agent tool set. Advisory:
   * composed into the system prompt; the harness still allows every tool
   * (D-24) and Cedar is unenforced (D-07). Absent = no tool guidance;
   * `[]` = the role uses no tools.
   */
  tools: z.array(z.string().min(1).max(64)).max(16).optional(),
  /** The agent's own instructions (system-prompt body). */
  prompt: z.string().min(1).max(DYNAMIC_AGENT_PROMPT_MAX),
});

export const PlanDocumentSchema = z
  .object({
    version: z.literal(1),
    goal: z.string().min(1).max(4_000),
    /**
     * Optional, never defaulted: plans without dynamic agents (all legacy
     * plans) parse to byte-identical output. Readers use `?? []`.
     */
    dynamicAgents: z.array(DynamicAgentSchema).max(MAX_DYNAMIC_AGENTS).optional(),
    tasks: z.array(PlanTaskSchema).min(1).max(PLAN_MAX_TASKS),
    report: PlanReportSchema,
  })
  .superRefine((plan, ctx) => {
    const seen = new Set<string>();
    for (const [index, task] of plan.tasks.entries()) {
      if (seen.has(task.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tasks', index, 'id'],
          message: `duplicate task id "${task.id}"`,
        });
      }
      seen.add(task.id);
    }
    const dynamicAgents = plan.dynamicAgents ?? [];
    const agentNames = new Set<string>();
    const usedWorkers = new Set(plan.tasks.map((task) => task.worker));
    for (const [index, agent] of dynamicAgents.entries()) {
      if (agentNames.has(agent.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dynamicAgents', index, 'name'],
          message: `duplicate dynamic agent name "${agent.name}"`,
        });
      }
      agentNames.add(agent.name);
      if (!usedWorkers.has(agent.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dynamicAgents', index],
          message: `"${agent.name}" is not used by any task — remove it or assign it to a task`,
        });
      }
    }
    if (seen.size !== plan.tasks.length) {
      return; // cycle/dependency checks are meaningless with duplicate ids
    }
    try {
      computeWaves(plan.tasks);
    } catch (error) {
      if (
        error instanceof UnknownDependencyError ||
        error instanceof PlanCycleError
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tasks'],
          message: error.message,
        });
      } else {
        throw error;
      }
    }
  });

export type PlanTask = z.infer<typeof PlanTaskSchema>;
export type PlanReport = z.infer<typeof PlanReportSchema>;
export type PlanDocument = z.infer<typeof PlanDocumentSchema>;
export type DynamicAgent = z.infer<typeof DynamicAgentSchema>;

export type PlanParseResult =
  | { ok: true; plan: PlanDocument }
  | { ok: false; issues: string[] };

/**
 * Parse and validate raw planner output. Accepts an object or a JSON string
 * (planner harnesses return text content blocks).
 */
export function parsePlanDocument(raw: unknown): PlanParseResult {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return { ok: false, issues: ['(root): output is not valid JSON'] };
    }
  }
  const result = PlanDocumentSchema.safeParse(candidate);
  if (result.success) {
    return { ok: true, plan: result.data };
  }
  return { ok: false, issues: formatPlanIssues(result.error) };
}

export function formatPlanIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    return `${path}: ${issue.message}`;
  });
}

/**
 * Corrective-feedback prompt fragment for planner retries:
 * appended to the planner conversation when its output fails validation.
 */
export function buildCorrectiveFeedback(issues: readonly string[]): string {
  return [
    'Your previous plan output failed validation. Fix ALL of the issues below and return ONLY the corrected JSON plan document, with no surrounding prose:',
    ...issues.map((issue) => `- ${issue}`),
  ].join('\n');
}

/** Definition fields compared when a replan starts from a saved plan (D-36). */
export const DYNAMIC_AGENT_FIELDS = [
  'description',
  'basedOn',
  'model',
  'tools',
  'prompt',
] as const;

export type DynamicAgentField = (typeof DYNAMIC_AGENT_FIELDS)[number];

/**
 * How a run-time replan treated one dynamic agent of the saved plan it
 * started from (D-36). Kept agents are not listed: an empty list means the
 * replan kept every saved dynamic agent as saved and added none.
 */
export interface DynamicAgentChange {
  name: string;
  change: 'changed' | 'dropped' | 'added';
  /** Fields that differ from the saved definition (`changed` only). */
  fields?: DynamicAgentField[];
}

function sameTools(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((tool, i) => tool === right[i]);
}

/**
 * Compare the dynamic agents of a saved plan with those of the plan a
 * replan produced from it. Agents are matched by name; tool lists compare as
 * sets (`undefined` and `[]` differ: no guidance vs no tools). Order: saved
 * agents in saved order, then added agents in generated order.
 */
export function diffDynamicAgents(
  saved: Pick<PlanDocument, 'dynamicAgents'>,
  generated: Pick<PlanDocument, 'dynamicAgents'>,
): DynamicAgentChange[] {
  const savedAgents = saved.dynamicAgents ?? [];
  const generatedAgents = generated.dynamicAgents ?? [];
  const byName = new Map(generatedAgents.map((agent) => [agent.name, agent]));
  const savedNames = new Set(savedAgents.map((agent) => agent.name));
  const changes: DynamicAgentChange[] = [];
  for (const agent of savedAgents) {
    const next = byName.get(agent.name);
    if (!next) {
      changes.push({ name: agent.name, change: 'dropped' });
      continue;
    }
    const fields = DYNAMIC_AGENT_FIELDS.filter((field) =>
      field === 'tools' ? !sameTools(agent.tools, next.tools) : agent[field] !== next[field],
    );
    if (fields.length > 0) {
      changes.push({ name: agent.name, change: 'changed', fields });
    }
  }
  for (const agent of generatedAgents) {
    if (!savedNames.has(agent.name)) {
      changes.push({ name: agent.name, change: 'added' });
    }
  }
  return changes;
}

/** Worker catalog entry for semantic plan validation. */
export interface CatalogWorker {
  name: string;
  description?: string | undefined;
  /** Tool names this worker may use. When present, allowedTools must ⊆ it. */
  tools?: string[] | undefined;
  /** Absent = system worker (the seeded catalog carries no kind). */
  kind?: 'system' | 'promoted' | undefined;
  /** Promoted catalog agents: the workflow they were promoted from. */
  source?: { workflowId: string } | undefined;
}

/**
 * Dynamic agent validation context. Passing one to
 * validatePlanAgainstCatalog enables dynamic agents for that validation.
 */
export interface DynamicAgentPolicy {
  /** Active promoted catalog agents. */
  promoted: readonly CatalogWorker[];
  /** The dynamic tool set: tools a dynamic agent's `tools` may name. */
  tools: readonly string[];
  /** Name-clash checks run at authoring time only (planner, savePlan). */
  checkClashes: boolean;
  /** Workflow being validated: its own promoted agents are exempt from clashes. */
  workflowId?: string | undefined;
}

/**
 * Model catalog entry: a Bedrock model the planner may assign to a task via
 * `modelOverride`, with complexity guidance for the planner's choice.
 */
export interface CatalogModel {
  /** Bedrock model id or inference profile id/ARN. */
  modelId: string;
  /** When to pick it, e.g. "fast/cheap — simple extraction or lookups". */
  description?: string | undefined;
}

/** Zod mirror of CatalogModel for validating admin-edited org settings. */
export const CatalogModelSchema = z.object({
  modelId: z.string().min(1).max(128),
  description: z.string().max(512).optional(),
});

const MONTH_NAMES =
  'January|February|March|April|May|June|July|August|September|October|November|December';
const WEEKDAY_NAMES =
  'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';

/**
 * Literal calendar-date patterns the planner may still write into task
 * prompts or report instructions despite planner rule 7 (decision D-22) —
 * that rule is an LLM instruction, not an enforced constraint, so
 * non-compliant output must be caught in validation. Task prompts are
 * authored once but may execute much later (saved static plans, schedules,
 * reruns), so a baked drafting-day date goes stale; recency must be phrased
 * relative to "today" and the actual run date is injected at runtime.
 * Matches "August 31, 2026", "31 August 2026", "Monday, August 31" style
 * openers, and ISO dates like "2026-08-31".
 */
const ABSOLUTE_DATE_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\b(?:${MONTH_NAMES})\\s+\\d{1,2},?\\s+\\d{4}\\b`, 'i'),
  new RegExp(`\\b\\d{1,2}\\s+(?:${MONTH_NAMES})\\s+\\d{4}\\b`, 'i'),
  new RegExp(`\\b(?:${WEEKDAY_NAMES}),?\\s+(?:${MONTH_NAMES})\\b`, 'i'),
  /\b\d{4}-\d{2}-\d{2}\b/,
];

/** True if `text` contains a literal calendar date (see ABSOLUTE_DATE_PATTERNS). */
export function containsAbsoluteDateReference(text: string): boolean {
  return ABSOLUTE_DATE_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Semantic validation beyond the schema (live-verified need, decisions D-14):
 * the planner must reference only registered workers and their real tool
 * names — without this it invents plausible tool names like "web_search".
 * The same failure mode applies to model ids, so when a model catalog is
 * provided, every task `modelOverride` must be one of its entries
 * (`undefined` skips the check — deployment offers no per-task models; an
 * empty catalog forbids overrides entirely).
 * Also rejects literal calendar dates in task prompts / report instructions
 * (decision D-22 — planner rule 7 asks the model not to write them, this
 * enforces it) so a drafting-day date can never freeze into a saved plan.
 *
 * Dynamic agents (decision D-34) are enabled by passing a `dynamic` policy.
 * Task workers then resolve inline `plan.dynamicAgents` → system catalog →
 * promoted catalog; inline definitions are checked for name clashes (when
 * `checkClashes`), `basedOn`, `model`, `tools` and literal dates; tasks on a
 * dynamic or catalog agent must leave `allowedTools` empty. Without a policy
 * a plan that defines dynamic agents gets one "not enabled" issue, and its
 * inline names stay unresolvable. The report worker is always system-only.
 * Returned issues feed the corrective-retry loop and the savePlan 422 path.
 */
export function validatePlanAgainstCatalog(
  plan: PlanDocument,
  catalog: readonly CatalogWorker[],
  modelCatalog?: readonly CatalogModel[],
  dynamic?: DynamicAgentPolicy,
): string[] {
  const byName = new Map(catalog.map((worker) => [worker.name, worker]));
  const issues: string[] = [];
  const workerNames = [...byName.keys()].join(', ');
  const modelIds = modelCatalog
    ? new Set(modelCatalog.map((model) => model.modelId))
    : undefined;

  const planAgents = plan.dynamicAgents ?? [];
  const inline = new Map<string, DynamicAgent>();
  const promoted = new Map<string, CatalogWorker>();
  if (dynamic) {
    for (const agent of planAgents) {
      if (!inline.has(agent.name)) inline.set(agent.name, agent);
    }
    for (const agent of dynamic.promoted) promoted.set(agent.name, agent);
    const systemNames = [...byName.keys()];
    for (const agent of inline.values()) {
      const label = `dynamicAgents.${agent.name}`;
      if (dynamic.checkClashes) {
        const clash = dynamicAgentNameClash(agent.name, byName, promoted, dynamic);
        if (clash) {
          issues.push(
            `${label}.name: "${agent.name}" clashes with ${clash} — pick another name`,
          );
        }
      }
      issues.push(
        ...validateDynamicAgentDefinition(agent, {
          label,
          systemNames,
          tools: dynamic.tools,
          ...(modelCatalog ? { modelCatalog } : {}),
        }),
      );
    }
  } else if (planAgents.length > 0) {
    issues.push(
      'dynamicAgents: dynamic agents are not enabled in this deployment — assign every task to a listed worker and remove "dynamicAgents"',
    );
  }
  for (const task of plan.tasks) {
    if (modelIds && task.modelOverride && !modelIds.has(task.modelOverride)) {
      issues.push(
        `tasks.${task.id}.modelOverride: unknown model "${task.modelOverride}" (available: ${
          [...modelIds].join(', ') || 'none — omit modelOverride'
        })`,
      );
    }
    if (containsAbsoluteDateReference(task.prompt)) {
      issues.push(
        `tasks.${task.id}.prompt: contains a literal calendar date — phrase recency relative to "today" (e.g. "the last 3 months"); the run date is injected at execution time`,
      );
    }
    if (inline.has(task.worker)) {
      if (task.allowedTools.length > 0) {
        issues.push(
          `tasks.${task.id}.allowedTools: "${task.worker}" is a dynamic agent — leave allowedTools empty and list the agent's tools in its "tools" instead`,
        );
      }
      continue;
    }
    const worker = byName.get(task.worker);
    if (!worker) {
      if (promoted.has(task.worker)) {
        if (task.allowedTools.length > 0) {
          issues.push(
            `tasks.${task.id}.allowedTools: "${task.worker}" is a catalog dynamic agent with its own tools — leave allowedTools empty`,
          );
        }
        continue;
      }
      const available = dynamic
        ? `${workerNames}; dynamic agents in this plan: ${
            [...inline.keys()].join(', ') || 'none'
          }; catalog agents: ${[...promoted.keys()].join(', ') || 'none'}`
        : workerNames;
      issues.push(
        `tasks.${task.id}.worker: unknown worker "${task.worker}" (available: ${available})`,
      );
      continue;
    }
    if (worker.tools) {
      const unknown = task.allowedTools.filter(
        (tool) => !worker.tools!.includes(tool),
      );
      if (unknown.length > 0) {
        issues.push(
          `tasks.${task.id}.allowedTools: worker "${task.worker}" has no tool(s) ${unknown
            .map((t) => `"${t}"`)
            .join(', ')} (its tools: ${worker.tools.join(', ') || 'none'})`,
        );
      }
    }
  }
  if (containsAbsoluteDateReference(plan.report.instructions)) {
    issues.push(
      `report.instructions: contains a literal calendar date — phrase recency relative to "today"; the run date is injected at execution time`,
    );
  }
  if (!byName.has(plan.report.worker)) {
    issues.push(
      `report.worker: unknown worker "${plan.report.worker}" (available: ${workerNames})`,
    );
  }
  return issues;
}

/**
 * What an inline dynamic agent name clashes with, if anything. A promoted
 * agent from the workflow being validated is exempt: promoting `x` out of
 * plan P leaves P defining `x` inline, and P must stay saveable (inline wins
 * at run time, so there is no ambiguity).
 */
function dynamicAgentNameClash(
  name: string,
  system: ReadonlyMap<string, CatalogWorker>,
  promoted: ReadonlyMap<string, CatalogWorker>,
  policy: DynamicAgentPolicy,
): string | undefined {
  if (system.has(name)) return 'a system worker';
  if ((RESERVED_AGENT_NAMES as readonly string[]).includes(name)) {
    return 'a reserved agent name';
  }
  const entry = promoted.get(name);
  if (
    entry &&
    !(policy.workflowId !== undefined && entry.source?.workflowId === policy.workflowId)
  ) {
    return 'a catalog agent';
  }
  return undefined;
}

/**
 * Rules shared by plan validation and the catalog promote/edit route, so a
 * definition is checked the same way wherever it is authored: `basedOn` must
 * be a system worker; `model` follows the task `modelOverride` rule
 * (undefined catalog skips, an empty one forbids); every `tools` entry must
 * be in the dynamic tool set; the prompt holds no literal calendar date.
 * Issues are prefixed with `ctx.label`.
 */
export function validateDynamicAgentDefinition(
  def: Pick<DynamicAgent, 'basedOn' | 'model' | 'tools' | 'prompt'>,
  ctx: {
    label: string;
    systemNames: readonly string[];
    tools: readonly string[];
    modelCatalog?: readonly CatalogModel[];
  },
): string[] {
  const issues: string[] = [];
  const { label } = ctx;
  if (
    def.basedOn !== undefined &&
    (!ctx.systemNames.includes(def.basedOn) ||
      (RESERVED_AGENT_NAMES as readonly string[]).includes(def.basedOn))
  ) {
    issues.push(
      `${label}.basedOn: "${def.basedOn}" is not a system worker (system workers: ${
        ctx.systemNames.join(', ') || 'none'
      })`,
    );
  }
  if (ctx.modelCatalog && def.model !== undefined) {
    const modelIds = ctx.modelCatalog.map((model) => model.modelId);
    if (!modelIds.includes(def.model)) {
      issues.push(
        `${label}.model: unknown model "${def.model}" (available: ${
          modelIds.join(', ') || 'none — omit model'
        })`,
      );
    }
  }
  if (def.tools) {
    const unknown = [...new Set(def.tools.filter((tool) => !ctx.tools.includes(tool)))];
    if (unknown.length > 0) {
      issues.push(
        `${label}.tools: unknown tool(s) ${unknown
          .map((t) => `"${t}"`)
          .join(', ')} (tools available to dynamic agents: ${ctx.tools.join(', ') || 'none'})`,
      );
    }
  }
  if (containsAbsoluteDateReference(def.prompt)) {
    issues.push(
      `${label}.prompt: contains a literal calendar date — phrase recency relative to "today" (e.g. "the last 3 months"); the run date is injected at execution time`,
    );
  }
  return issues;
}

export type ResolvedPlanAgent =
  | { kind: 'dynamic'; def: DynamicAgent }
  | { kind: 'system' }
  | { kind: 'promoted' }
  | { kind: 'unknown' };
/**
 * Resolve a task worker name: inline dynamic agent → system worker →
 * promoted catalog agent → unknown. Callers that look the catalog up
 * themselves (PrepareTaskInput) omit `promotedNames` and treat `unknown`
 * as "try the catalog".
 */
export function resolvePlanAgent(
  plan: Pick<PlanDocument, 'dynamicAgents'>,
  worker: string,
  systemNames: Iterable<string>,
  promotedNames?: Iterable<string>,
): ResolvedPlanAgent {
  const def = plan.dynamicAgents?.find((agent) => agent.name === worker);
  if (def) return { kind: 'dynamic', def };
  if (new Set(systemNames).has(worker)) return { kind: 'system' };
  if (promotedNames && new Set(promotedNames).has(worker)) {
    return { kind: 'promoted' };
  }
  return { kind: 'unknown' };
}

/**
 * The per-invocation system prompt for a dynamic agent: the dynamic_agent
 * harness envelope, the role, the base agent's instructions when the agent
 * specialises one, the advisory tool guidance when `tools` is set, then the
 * agent's own prompt. Blocks are separated by a blank line.
 */
export function composeDynamicSystemPrompt(args: {
  envelope: string;
  name: string;
  description?: string | undefined;
  base?: { name: string; instructions: string } | undefined;
  tools?: readonly string[] | undefined;
  prompt: string;
}): string {
  const blocks: (string | undefined)[] = [
    args.envelope,
    `## Your role: ${args.name}${args.description ? `\n${args.description}` : ''}`,
    args.base
      ? `## Base specialist instructions (${args.base.name})\n${args.base.instructions}`
      : undefined,
    args.tools === undefined
      ? undefined
      : `## Tools for this role\n${
          args.tools.length > 0
            ? `For this role, use only these tools: ${args.tools.join(', ')}. If the task needs a tool outside this list, say so in your output instead of calling it.`
            : 'This role uses no tools: work from the task inputs and your own knowledge.'
        }`,
    args.base ? `## Specialisation\n${args.prompt}` : `## Instructions\n${args.prompt}`,
  ];
  return blocks.filter((block): block is string => Boolean(block)).join('\n\n');
}
