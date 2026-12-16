/**
 * Run/task record contracts + DynamoDB single-table key conventions
 * and S3 artifact key conventions.
 * Shared by the interpreter handlers, the API, and the web app.
 */
import { z } from 'zod';
import { DYNAMIC_AGENT_FIELDS, DynamicAgentSchema } from './plan';

export const RUN_STATUSES = ['running', 'succeeded', 'partial', 'failed'] as const;
export const TASK_STATUSES = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'skipped',
] as const;
export const TRIGGER_SOURCES = ['schedule', 'manual'] as const;

export const RunStatusSchema = z.enum(RUN_STATUSES);
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export const TriggerSourceSchema = z.enum(TRIGGER_SOURCES);

export type RunStatus = z.infer<typeof RunStatusSchema>;
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
export type TriggerSource = z.infer<typeof TriggerSourceSchema>;

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const PLAN_MODES = ['static', 'replan-each-run'] as const;
export const PlanModeSchema = z.enum(PLAN_MODES);
export type PlanMode = z.infer<typeof PlanModeSchema>;

/**
 * Run-level failure handling (D-20):
 * - contain: task failures skip dependents; the report flags gaps.
 * - fail-fast: the first task failure stops the whole run; no report.
 * - retry-run: after a full pass with failures, re-execute the failed and
 *   skipped tasks (succeeded artifacts are kept) for up to maxAttempts total
 *   passes; when attempts are exhausted, fall back to contain semantics.
 */
export const FAILURE_POLICIES = ['contain', 'fail-fast', 'retry-run'] as const;
export const FailurePolicySchema = z.enum(FAILURE_POLICIES);
export type FailurePolicy = z.infer<typeof FailurePolicySchema>;
export const MAX_RUN_ATTEMPTS_LIMIT = 3;

export const WorkflowRecordSchema = z.object({
  workflowId: z.string().min(1),
  name: z.string().min(1).max(128),
  goal: z.string().min(1).max(4_000),
  planMode: PlanModeSchema.default('static'),
  failurePolicy: FailurePolicySchema.default('contain'),
  /** Total passes for retry-run (1-3). Ignored by other policies. */
  maxAttempts: z.number().int().min(1).max(MAX_RUN_ATTEMPTS_LIMIT).default(3),
  latestVersion: z.number().int().min(0),
  schedule: z
    .object({
      expression: z.string().min(1),
      enabled: z.boolean(),
    })
    .optional(),
  createdAt: z.string(),
  createdBy: z.string().optional(),
});
export type WorkflowRecord = z.infer<typeof WorkflowRecordSchema>;

/** GSI used to list entities across partitions (workflow catalog). */
export const LIST_INDEX_NAME = 'gsi1';

/**
 * Tools the harness itself adds to every agent (D-37). They are in no plan's
 * tools list, so a tools-list adherence check ignores them.
 * `retrieve_context` reads tool results the harness offloaded from context.
 */
export const HARNESS_INTERNAL_TOOLS: readonly string[] = ['retrieve_context'];

/**
 * A tool name as a plan's tools list names it. Gateway tools reach the model
 * as `<GatewayTargetName>___<tool>`; built-in and harness tools are bare.
 */
export function normalizeToolName(name: string): string {
  const at = name.lastIndexOf('___');
  return at >= 0 ? name.slice(at + 3) : name;
}

/**
 * How often a task's harness session called one tool (D-37). Counts cover
 * every attempt of the task: Step Functions retries and retry-run passes
 * reuse the same session. `errors` counts tool results with status `error`.
 */
export const ToolCallCountSchema = z.object({
  name: z.string().min(1),
  calls: z.number().int().min(0),
  errors: z.number().int().min(0),
});
export type ToolCallCount = z.infer<typeof ToolCallCountSchema>;

export const TaskRecordSchema = z.object({
  runId: z.string().min(1),
  taskId: z.string().min(1),
  status: TaskStatusSchema,
  /** Failure message or skip reason. */
  statusReason: z.string().optional(),
  artifactKey: z.string().optional(),
  tokens: TokenUsageSchema.optional(),
  /**
   * Tool calls read from the task's harness session, sorted by name (D-37).
   * Absent on records written before D-37, for workers registered by ARN
   * only, and when the best-effort read failed.
   */
  toolCalls: z.array(ToolCallCountSchema).optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

/**
 * One saved revision of a run's report. Version 1 is the interpreter's
 * original `report.md` (immutable); later versions are user edits saved via
 * the API, each as its own S3 object. `reportArtifactKey` on the run always
 * points at the latest version.
 */
export const ReportVersionSchema = z.object({
  version: z.number().int().min(1),
  artifactKey: z.string().min(1),
  savedAt: z.string(),
  /** Caller id for user edits; absent on the generated original. */
  savedBy: z.string().optional(),
  /** Short change note (e.g. the chat proposal's rationale). */
  note: z.string().max(512).optional(),
});
export type ReportVersion = z.infer<typeof ReportVersionSchema>;

/** Record form of DynamicAgentChange (plan.ts diffDynamicAgents, D-36). */
export const DynamicAgentChangeSchema = z.object({
  name: z.string().min(1),
  change: z.enum(['changed', 'dropped', 'added']),
  fields: z.array(z.enum(DYNAMIC_AGENT_FIELDS)).optional(),
});

export const RunRecordSchema = z.object({
  runId: z.string().min(1),
  workflowId: z.string().min(1),
  planVersion: z.number().int().min(1),
  status: RunStatusSchema,
  trigger: TriggerSourceSchema,
  goal: z.string().optional(),
  failurePolicy: FailurePolicySchema.optional(),
  maxAttempts: z.number().int().min(1).optional(),
  /** Completed execution passes (retry-run bumps it per retry). */
  attempts: z.number().int().min(1).optional(),
  /**
   * The planner wrote this run's plan at run time (replan-each-run). Then
   * `planVersion` is the workflow's latest saved version when the run
   * started, not the plan the run executed (that is the run's own `plan`).
   */
  replanned: z.boolean().optional(),
  /**
   * Saved plan version the run-time replan started from (D-36). Absent on
   * static runs, on runs recorded before D-36, and when no usable saved plan
   * existed (the replan then started from the goal alone).
   */
  startingPlanVersion: z.number().int().min(1).optional(),
  /** Planner attempts the run-time replan took, corrective retries included. */
  plannerAttempts: z.number().int().min(1).optional(),
  /**
   * Saved dynamic agents the replan changed or dropped, and agents it added
   * (D-36). Present only with `startingPlanVersion`; empty = none.
   */
  dynamicAgentChanges: z.array(DynamicAgentChangeSchema).optional(),
  tokens: TokenUsageSchema.optional(),
  /** Latest report version's key (the original until a user edit is saved). */
  reportArtifactKey: z.string().optional(),
  /**
   * Edit history, oldest first. Absent until the first user edit; readers
   * treat a missing list as [{ version: 1, artifactKey: reportArtifactKey }].
   */
  reportVersions: z.array(ReportVersionSchema).optional(),
  sfnExecutionArn: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

/**
 * A run's report version list. Runs created before editing existed have no
 * list; synthesize v1 from reportArtifactKey so callers always see ≥1 entry.
 */
export function reportVersionsOf(run: Record<string, unknown>): ReportVersion[] {
  const stored = run.reportVersions;
  if (Array.isArray(stored) && stored.length > 0) {
    return stored as ReportVersion[];
  }
  return [
    {
      version: 1,
      artifactKey: String(run.reportArtifactKey ?? ''),
      savedAt: String(run.finishedAt ?? run.startedAt ?? ''),
    },
  ];
}

/** The report pseudo-task id used by the interpreter's final step. */
export const REPORT_TASK_ID = '__report';

/**
 * Per-agent runtime configuration (design: runtime-configurable prompts).
 * Deploy seeds the `default*` fields from the synthesized harness configs on
 * every deploy; admins set `instructionsOverride` from the UI. The override
 * is applied at invocation time as an InvokeHarness systemPrompt override —
 * the deployed harness resource itself is never mutated at runtime.
 */
export const AgentConfigRecordSchema = z.object({
  /** Harness name (worker key, 'planner', or the report worker). */
  name: z.string().min(1).max(64),
  description: z.string().max(1_024).optional(),
  /** Baked instructions from the deployed config (refreshed each deploy). */
  defaultInstructions: z.string().min(1).max(50_000),
  /** The agent's deployed default model id. */
  defaultModelId: z.string().min(1).max(128),
  /**
   * The agent's deployed output-token cap (limits.maxTokens). Carried into
   * per-invocation model overrides: an InvokeHarness Model override REPLACES
   * the deployed bedrockModelConfig, so omitting MaxTokens there silently
   * reverts the agent to the service default cap (live MaxTokensReached
   * finding on a modelOverride task).
   */
  defaultMaxTokens: z.number().int().min(1).optional(),
  /**
   * The agent's deployed adaptive-thinking effort (thinkingEffort).
   * Applied per-invocation on the planner path; CFN cannot express it.
   */
  defaultThinkingEffort: z.enum(['low', 'medium', 'high']).optional(),
  /**
   * Deployed tool surface for UI display: gateway tool names plus the
   * capability markers 'browser' and 'code_interpreter'. Informational —
   * plan validation uses the WORKER_CATALOG item, not this field.
   */
  defaultTools: z.array(z.string()).optional(),
  /** Admin-set replacement for defaultInstructions; absent = use default. */
  instructionsOverride: z.string().min(1).max(50_000).optional(),
  /** Admin-set model replacing the deployed default; absent = use default. */
  modelOverride: z.string().min(1).max(128).optional(),
  /**
   * Admin-set thinking effort: overrides defaultThinkingEffort; 'off'
   * disables thinking outright; absent = use the deployed default.
   */
  thinkingEffortOverride: z.enum(['off', 'low', 'medium', 'high']).optional(),
  updatedAt: z.string().optional(),
  updatedBy: z.string().optional(),
});
export type AgentConfigRecord = z.infer<typeof AgentConfigRecordSchema>;

/**
 * Organization-wide settings (admin-editable). Absent fields fall back to
 * the deployed defaults (e.g. the MODEL_CATALOG environment).
 */
/** Report chat conversation-length bounds (turns = user + assistant messages). */
export const CHAT_MAX_TURNS_DEFAULT = 100;
export const CHAT_MAX_TURNS_LIMIT = 500;

export const OrgSettingsRecordSchema = z.object({
  /** Replaces the deployed model catalog for planner model assignment. */
  modelCatalog: z
    .array(
      z.object({
        modelId: z.string().min(1).max(128),
        description: z.string().max(512).optional(),
      }),
    )
    .max(16)
    .optional(),
  /**
   * Longest conversation the report chat accepts, in turns. Absent = the
   * platform default (CHAT_MAX_TURNS_DEFAULT). The client re-sends the whole
   * transcript each turn, so this bounds prompt size and cost.
   */
  chatMaxTurns: z.number().int().min(1).max(CHAT_MAX_TURNS_LIMIT).optional(),
  updatedAt: z.string().optional(),
  updatedBy: z.string().optional(),
});
export type OrgSettingsRecord = z.infer<typeof OrgSettingsRecordSchema>;

/** Partition holding promoted (reusable) dynamic agents. */
export const AGENT_CATALOG_PK = 'AGENT_CATALOG';

export const CATALOG_AGENT_STATUSES = ['active', 'retired'] as const;

/**
 * A promoted dynamic agent: reusable data, not a deployed harness. It runs
 * on the shared `dynamic_agent` harness like an inline plan definition.
 * Retired rows stay for history and can be restored; only active rows are
 * offered to the planner and resolved at run time.
 */
export const CatalogAgentRecordSchema = DynamicAgentSchema.extend({
  status: z.enum(CATALOG_AGENT_STATUSES),
  /** Optimistic-concurrency counter: 1 on promotion, +1 per edit/retire. */
  version: z.number().int().min(1),
  /** Where it was promoted from (a saved plan version or a run's plan). */
  source: z.object({
    workflowId: z.string().min(1),
    planVersion: z.number().int().min(1).optional(),
    runId: z.string().min(1).optional(),
    agentName: z.string().min(1).max(64),
  }),
  promotedAt: z.string(),
  promotedBy: z.string().optional(),
  updatedAt: z.string().optional(),
  updatedBy: z.string().optional(),
});
export type CatalogAgentRecord = z.infer<typeof CatalogAgentRecordSchema>;

/** DynamoDB single-table key builders. */
export const tableKeys = {
  workflowMeta: (workflowId: string) => ({
    pk: `WF#${workflowId}`,
    sk: 'META',
  }),
  /** GSI attributes stamped on workflow meta items for catalog listing. */
  workflowListIndex: (createdAtIso: string, workflowId: string) => ({
    gsi1pk: 'WORKFLOW',
    gsi1sk: `${createdAtIso}#${workflowId}`,
  }),
  plannerJob: (jobId: string) => ({
    pk: `JOB#${jobId}`,
    sk: 'META',
  }),
  planVersion: (workflowId: string, version: number) => ({
    pk: `WF#${workflowId}`,
    sk: `VER#${String(version).padStart(6, '0')}`,
  }),
  /** Canonical run record, addressable by runId alone (handlers). */
  run: (runId: string) => ({
    pk: `RUN#${runId}`,
    sk: 'META',
  }),
  /** Lightweight listing item under the workflow partition (UI run history). */
  runListItem: (workflowId: string, startedAtIso: string, runId: string) => ({
    pk: `WF#${workflowId}`,
    sk: `RUN#${startedAtIso}#${runId}`,
  }),
  task: (runId: string, taskId: string) => ({
    pk: `RUN#${runId}`,
    sk: `TASK#${taskId}`,
  }),
  /** Slide deck for one report version (D-39); lives in the run partition. */
  deck: (runId: string, version: number) => ({
    pk: `RUN#${runId}`,
    sk: `DECK#v${String(version).padStart(6, '0')}`,
  }),
  /** Per-agent runtime config: deploy-seeded defaults + admin overrides. */
  agentConfig: (agentName: string) => ({
    pk: 'CONFIG',
    sk: `AGENT#${agentName}`,
  }),
  /**
   * Deploy-seeded worker catalog (names + descriptions + tool scopes) for
   * planner grounding and plan validation. Lives in the table rather than
   * Lambda env because rich worker descriptions blew the 4KB env limit
   * (live deploy finding). Source of truth remains the workload manifest;
   * every deploy overwrites this item.
   */
  workerCatalog: () => ({
    pk: 'CONFIG',
    sk: 'WORKER_CATALOG',
  }),
  /** Deck branding seeded from the workload's theme file (D-39). */
  deckTheme: () => ({
    pk: 'CONFIG',
    sk: 'DECK_THEME',
  }),
  /** Organization-wide settings (single item per deployment). */
  orgSettings: () => ({
    pk: 'CONFIG',
    sk: 'ORG',
  }),
  /** Promoted dynamic agent (reusable catalog row). */
  catalogAgent: (name: string) => ({
    pk: AGENT_CATALOG_PK,
    sk: `AGENT#${name}`,
  }),
} as const;

/** S3 artifact key builders. */
export const artifactKeys = {
  task: (workflowId: string, runId: string, taskId: string) =>
    `artifacts/${workflowId}/${runId}/${taskId}/output.md`,
  report: (workflowId: string, runId: string) =>
    `artifacts/${workflowId}/${runId}/report.md`,
  /** User-edited report revisions (version ≥ 2); v1 is `report`. */
  reportVersion: (workflowId: string, runId: string, version: number) =>
    `artifacts/${workflowId}/${runId}/report.v${version}.md`,
  /** Slide deck built from report version `version` (D-39). */
  deckPptx: (workflowId: string, runId: string, version: number) =>
    `artifacts/${workflowId}/${runId}/deck.v${version}.pptx`,
  /** The validated deck JSON the .pptx was rendered from. */
  deckJson: (workflowId: string, runId: string, version: number) =>
    `artifacts/${workflowId}/${runId}/deck.v${version}.json`,
} as const;

// ── Slide decks (D-39) ─────────────────────────────────────────────────────

export const DECK_STATUSES = ['pending', 'running', 'succeeded', 'failed'] as const;
export const DeckStatusSchema = z.enum(DECK_STATUSES);
export type DeckStatus = z.infer<typeof DeckStatusSchema>;

/**
 * Minutes after which a pending/running deck job counts as abandoned, so a
 * new request may replace it (the job Lambda times out well before this).
 */
export const DECK_JOB_STALE_MINUTES = 15;

/**
 * One deck per report version, stored in the run's partition (so deleting
 * the workflow deletes it). Every job write is conditional on `jobId`, so a
 * superseded job can never overwrite a newer one's result.
 */
export const DeckRecordSchema = z.object({
  runId: z.string().min(1),
  /** Report version the deck is built from. */
  version: z.number().int().min(1),
  jobId: z.string().min(1),
  status: DeckStatusSchema,
  /** The .pptx key, set on success. */
  artifactKey: z.string().optional(),
  /** The deck JSON key, set on success. */
  jsonKey: z.string().optional(),
  slideCount: z.number().int().min(1).optional(),
  /** Figures on the slides that do not appear in the report. */
  warnings: z.array(z.string()).max(20).optional(),
  /** User-facing failure reason. */
  error: z.string().max(1_000).optional(),
  /** Harness turns used: 1, or 2 when a repair turn ran. */
  attempts: z.number().int().min(1).optional(),
  requestedBy: z.string().optional(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
});
export type DeckRecord = z.infer<typeof DeckRecordSchema>;

// ── Plan draft progress (planner job records) ──────────────────────────────

/**
 * Phases a plan draft passes through. Plan drafting is ONE long model call
 * — live-measured at 62–100s total with the first token at ~1s (planner on
 * a deep model at high thinking effort) — so these phases are derived from
 * what the planner has actually emitted so far, never from a timer. A
 * progress bar driven by elapsed time would be a fiction.
 *
 * - `thinking`    invoked, no output yet
 * - `drafting`    emitting the tasks array
 * - `finalizing`  tasks done, emitting the report configuration
 * - `validating`  stream complete, checking schema + worker/tool catalog
 * - `retrying`    validation failed; a corrective attempt is running
 */
export const PLAN_DRAFT_PHASES = [
  'thinking',
  'drafting',
  'finalizing',
  'validating',
  'retrying',
] as const;

export const PlanDraftPhaseSchema = z.enum(PLAN_DRAFT_PHASES);
export type PlanDraftPhase = (typeof PLAN_DRAFT_PHASES)[number];

export const PlanDraftProgressSchema = z.object({
  phase: PlanDraftPhaseSchema,
  /** 1-based planner attempt; >1 means a corrective retry (≤2 retries). */
  attempt: z.number().int().min(1),
  /** Task names emitted so far, in order — the UI's live signal. */
  taskNames: z.array(z.string()).default([]),
  /** Plan JSON characters received so far (rough completeness signal). */
  charsReceived: z.number().int().min(0),
  updatedAt: z.string(),
});
export type PlanDraftProgress = z.infer<typeof PlanDraftProgressSchema>;
