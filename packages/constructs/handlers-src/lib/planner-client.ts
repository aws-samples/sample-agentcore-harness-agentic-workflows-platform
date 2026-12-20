/**
 * PlannerClient — invokes the Planner harness and validates its output into
 * a PlanDocument, with corrective-feedback retries.
 *
 * Uses the real data-plane SDK (`InvokeHarnessCommand`, verified against
 * @aws-sdk/client-bedrock-agentcore 3.1119.0). Corrective retries reuse the
 * SAME runtime session, so the planner sees its previous attempt and the
 * validation issues as conversation turns.
 *
 * Shared by the interpreter's PrepareRun handler (replan-each-run) and
 * the API's planner-job handler (authoring-time drafts).
 */
import {
  BedrockAgentCoreClient,
  InvokeHarnessCommand,
  type HarnessBedrockModelConfig,
} from '@aws-sdk/client-bedrock-agentcore';
import {
  buildCorrectiveFeedback,
  parsePlanDocument,
  validatePlanAgainstCatalog,
  type CatalogModel,
  type CatalogWorker,
  type PlanDocument,
  type PlanDraftPhase,
  type PlanDraftProgress,
} from '@agentic-platform/plan-schema';
import { temporalGroundingBlock } from './prompt-context';
import {
  dynamicAgentPolicy,
  type DynamicPlanningContext,
  type ResolvedModelInvocation,
} from './runtime-config';

const client = new BedrockAgentCoreClient({});

export type WorkerCatalogEntry = CatalogWorker;
export type ModelCatalogEntry = CatalogModel;

export interface GeneratePlanArgs {
  plannerHarnessArn: string;
  goal: string;
  /** Workers the plan may reference — embedded in the planner user message. */
  workerCatalog: WorkerCatalogEntry[];
  /**
   * Bedrock models the planner may assign per task via `modelOverride`, with
   * complexity guidance. Omit to disable per-task model selection (overrides
   * are then rejected in validation only when explicitly provided as []).
   */
  modelCatalog?: ModelCatalogEntry[];
  /**
   * Admin-configured replacement for the planner's baked instructions
   * (runtime-configurable prompts, D-19). Applied as a per-invocation
   * systemPrompt override; the deployed harness is untouched.
   */
  instructionsOverride?: string;
  /**
   * Per-invocation model override (admin model choice and/or extended
   * thinking). Resolve via resolveModelInvocation(); undefined = the
   * deployed harness model config applies unchanged.
   */
  model?: ResolvedModelInvocation;
  /** ≥33 chars (runtime session requirement); reused across retries. */
  sessionId: string;
  /** Corrective retries after the first attempt. Default 2. */
  maxRetries?: number;
  /**
   * Called as the plan is produced, so callers can surface progress on a
   * 60–100s call (the API's planner-job persists it to the job record for
   * the review UI to poll). Callbacks are already rate-limited to
   * PROGRESS_INTERVAL_MS while streaming; phase changes always fire.
   * Throwing from here never fails the draft.
   */
  onProgress?: (progress: Omit<PlanDraftProgress, 'updatedAt'>) => void;
  /**
   * Dynamic agent planning context (loadDynamicPlanningContext). Omit when
   * the deployment has no dynamic_agent harness: the planner then sees no
   * "# Dynamic agents" section and validation rejects dynamic agents.
   */
  dynamic?: DynamicPlanningContext;
  /** Workflow being planned: its own promoted agents are exempt from name clashes. */
  workflowId?: string;
  /**
   * The workflow's latest saved plan, for a run-time replan (D-36). The
   * planner starts from it and changes only what it must, so the owner's
   * edits steer every run. Omit to plan from the goal alone.
   */
  startingPlan?: StartingPlan;
}

/** A saved plan version that a replan starts from (D-36). */
export interface StartingPlan {
  version: number;
  plan: PlanDocument;
}

export interface GeneratePlanResult {
  plan: PlanDocument;
  attempts: number;
  rawText: string;
}

export class PlanGenerationError extends Error {
  constructor(
    public readonly issues: string[],
    public readonly attempts: number,
  ) {
    super(
      `Planner output failed validation after ${attempts} attempt(s): ${issues.join('; ')}`,
    );
    this.name = 'PlanGenerationError';
  }
}

/** How often streaming progress is recomputed while the plan is drafted. */
export const PROGRESS_INTERVAL_MS = 500;

const TASKS_KEY = '"tasks"';
const REPORT_KEY = '"report"';
const DYNAMIC_AGENTS_KEY = '"dynamicAgents"';
/**
 * Task `name` values in the partial document. Besides tasks, only dynamic
 * agent definitions carry a `name` field (report has worker/format/
 * instructions), so scanning the text after the `tasks` key up to the
 * `report` or `dynamicAgents` key, whichever comes first, yields exactly the
 * task names, in order, each appearing as the model completes it.
 */
const TASK_NAME_PATTERN = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

function decodeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw; // truncated escape mid-stream; the next tick will parse
  }
}

/**
 * Derive plan-draft progress from however much of the plan document has
 * arrived. Pure, so the phase shown to a user is a function of real model
 * output rather than elapsed time — the planner's first token lands at ~1s
 * and the remaining 60–100s is spent emitting the tasks, which is exactly
 * what this reports.
 */
export function derivePlanDraftProgress(
  partial: string,
  attempt: number,
): Omit<PlanDraftProgress, 'updatedAt'> {
  const charsReceived = partial.length;
  if (charsReceived === 0) {
    return {
      phase: attempt > 1 ? 'retrying' : 'thinking',
      attempt,
      taskNames: [],
      charsReceived,
    };
  }
  const taskNames: string[] = [];
  let phase: PlanDraftPhase = 'drafting';
  const tasksAt = partial.indexOf(TASKS_KEY);
  if (tasksAt >= 0) {
    const reportAt = partial.indexOf(REPORT_KEY, tasksAt);
    const dynamicAt = partial.indexOf(DYNAMIC_AGENTS_KEY, tasksAt);
    const ends = [reportAt, dynamicAt].filter((at) => at >= 0);
    const endAt = ends.length > 0 ? Math.min(...ends) : -1;
    const scope =
      endAt >= 0 ? partial.slice(tasksAt, endAt) : partial.slice(tasksAt);
    TASK_NAME_PATTERN.lastIndex = 0;
    for (let m = TASK_NAME_PATTERN.exec(scope); m; m = TASK_NAME_PATTERN.exec(scope)) {
      taskNames.push(decodeJsonString(m[1] ?? ''));
    }
    if (reportAt >= 0) {
      phase = 'finalizing';
    }
  }
  return { phase, attempt, taskNames, charsReceived };
}

/**
 * Rate-limited progress emitter for one planner attempt. Phase boundaries
 * report unconditionally; streaming updates are gated so a 5,000-delta
 * response does not trigger 5,000 derivations (or 5,000 DynamoDB writes in
 * the caller). A throwing callback is logged, never propagated — progress
 * reporting must not be able to fail a draft.
 */
function progressReporter(
  onProgress: GeneratePlanArgs['onProgress'],
  attempt: number,
) {
  let lastAt = 0;
  const send = (progress: Omit<PlanDraftProgress, 'updatedAt'>): void => {
    lastAt = Date.now();
    try {
      onProgress?.(progress);
    } catch (error) {
      console.warn('planner progress callback failed', error);
    }
  };
  return {
    /** Report now, optionally forcing a phase the partial text cannot show. */
    emit(partial: string, phase?: PlanDraftPhase): void {
      if (!onProgress) return;
      const derived = derivePlanDraftProgress(partial, attempt);
      send(phase ? { ...derived, phase } : derived);
    },
    /** Report at most once per PROGRESS_INTERVAL_MS while streaming. */
    maybeEmit(partial: string): void {
      if (!onProgress) return;
      if (Date.now() - lastAt < PROGRESS_INTERVAL_MS) return;
      send(derivePlanDraftProgress(partial, attempt));
    },
  };
}

export async function generatePlan(
  args: GeneratePlanArgs,
): Promise<GeneratePlanResult> {
  const maxRetries = args.maxRetries ?? 2;
  let message = buildPlannerUserMessage(
    args.goal,
    args.workerCatalog,
    args.modelCatalog,
    args.dynamic,
    args.startingPlan,
  );
  let lastIssues: string[] = [];

  for (let attempt = 1; attempt <= 1 + maxRetries; attempt++) {
    const progress = progressReporter(args.onProgress, attempt);
    // Streamed rather than buffered so progress reflects real output. The
    // collected text is identical to invokeHarnessText's result.
    progress.emit('');
    let rawText = '';
    for await (const delta of invokeHarnessStream({
      harnessArn: args.plannerHarnessArn,
      sessionId: args.sessionId,
      text: message,
      ...(args.instructionsOverride
        ? { systemPrompt: args.instructionsOverride }
        : {}),
      ...(args.model ? { model: args.model } : {}),
    })) {
      rawText += delta;
      progress.maybeEmit(rawText);
    }
    progress.emit(rawText, 'validating');
    const parsed = parsePlanDocument(stripCodeFences(rawText));
    if (parsed.ok) {
      // Schema-valid is not enough: workers, tool names, and model ids must
      // be real (live finding D-14 — the planner invents names otherwise).
      const semanticIssues = validatePlanAgainstCatalog(
        parsed.plan,
        args.workerCatalog,
        args.modelCatalog,
        dynamicAgentPolicy(args.dynamic, {
          checkClashes: true,
          workflowId: args.workflowId,
        }),
      );
      if (semanticIssues.length === 0) {
        return { plan: parsed.plan, attempts: attempt, rawText };
      }
      lastIssues = semanticIssues;
      message = buildCorrectiveFeedback(semanticIssues);
      continue;
    }
    lastIssues = parsed.issues;
    // Same session: the planner sees its own previous output + this feedback.
    message = buildCorrectiveFeedback(parsed.issues);
  }
  throw new PlanGenerationError(lastIssues, 1 + maxRetries);
}

export function buildPlannerUserMessage(
  goal: string,
  workerCatalog: WorkerCatalogEntry[],
  modelCatalog?: ModelCatalogEntry[],
  dynamic?: DynamicPlanningContext,
  startingPlan?: StartingPlan,
): string {
  const catalog = [
    ...workerCatalog.map((worker) => {
      const tools =
        worker.tools && worker.tools.length > 0
          ? ` (tools: ${worker.tools.join(', ')})`
          : '';
      return `- ${worker.name}${tools}${worker.description ? `: ${worker.description}` : ''}`;
    }),
    ...(dynamic?.promoted ?? []).map((agent) => {
      const tools =
        agent.tools === undefined
          ? 'none listed'
          : agent.tools.length > 0
            ? agent.tools.join(', ')
            : 'none (works from its inputs)';
      return `- ${agent.name} (reusable dynamic agent; tools: ${tools})${agent.description ? `: ${agent.description}` : ''}`;
    }),
  ].join('\n');
  const modelSection =
    modelCatalog && modelCatalog.length > 0
      ? [
          `# Available models`,
          [
            modelCatalog
              .map(
                (model) =>
                  `- ${model.modelId}${model.description ? `: ${model.description}` : ''}`,
              )
              .join('\n'),
            `Set each task's "modelOverride" to the id that matches the task's complexity — a lighter model for simple extraction or lookups, a stronger one for deep synthesis. Use ONLY ids from this list; omit "modelOverride" to accept the worker's default model.`,
          ].join('\n\n'),
        ]
      : [];
  return [
    `# Research goal`,
    goal,
    `# Context`,
    `${temporalGroundingBlock()} Use this date for your own planning decisions only. Do NOT write it (or any absolute date) into task prompts — the plan may be saved and executed on a later date, and each worker receives the actual execution date in its own request context at run time. Phrase recency in task prompts relative to "today" (e.g. "the last 3 months"), never as fixed dates.`,
    `# Available workers`,
    catalog,
    ...modelSection,
    ...(dynamic ? [`# Dynamic agents`, dynamicAgentsSection(dynamic)] : []),
    ...(startingPlan
      ? [`# Saved plan (your starting point)`, startingPlanSection(startingPlan)]
      : []),
    `Produce the plan now. Return ONLY the JSON plan document — no prose, no code fences.`,
  ].join('\n\n');
}

/** The "# Dynamic agents" contract shown to the planner when the feature is on. */
function dynamicAgentsSection(dynamic: DynamicPlanningContext): string {
  const notes = [
    dynamic.tools.includes('browser')
      ? ` "browser" reads and navigates web pages.`
      : '',
    dynamic.tools.includes('code_interpreter')
      ? ` "code_interpreter" runs Python for calculations and data processing.`
      : '',
  ].join('');
  const toolsRule =
    dynamic.tools.length > 0
      ? `"tools" is the minimum subset of these tools the role needs: ${dynamic.tools.join(', ')}.${notes} Use "tools": [] for a synthesis-only agent that works from its task inputs.`
      : `No tools are available to dynamic agents; use "tools": [].`;
  return [
    `When no listed worker fits a task, you may define a dynamic agent for it, or specialise a listed system worker by setting "basedOn" to that worker's name. Prefer a listed worker (including a reusable dynamic agent above) whenever one fits.`,
    `Define dynamic agents in a top-level "dynamicAgents" array placed BEFORE "tasks": "dynamicAgents": [{ "name": "...", "description": "...", "basedOn": "...", "model": "...", "tools": [...], "prompt": "..." }]. "basedOn" and "model" are optional.`,
    [
      `Rules:`,
      `- At most ${dynamic.maxAgents} dynamic agents per plan, and every one must be used by at least one task.`,
      `- "name" is snake_case: starts with a letter, then only a-z, 0-9 and _, at most 40 characters. It must not equal a listed worker or planner, report_chat, dynamic_agent or deck_generator.`,
      `- A task that uses a dynamic agent (one defined in this plan or a reusable one listed above) sets "worker" to the agent's name and omits "allowedTools". A reusable agent already has its own tools.`,
      `- ${toolsRule}`,
      `- "prompt" is a complete brief for the agent: its role, scope, output format and tool budget. Phrase recency relative to "today"; never write absolute dates.`,
      `- "model" is an id from "# Available models" chosen by the role's complexity; omit it to use the default model.`,
      `- The report worker must be a listed worker, never a dynamic agent.`,
      `- Independent tasks on dynamic agents run in parallel, like any other tasks.`,
    ].join('\n'),
  ].join('\n\n');
}

/**
 * The saved plan a run-time replan starts from (D-36). Strongly anchored:
 * the owner saved this plan, so it is the default and the planner needs a
 * reason (an invalid reference or a changed goal) for each change. The
 * corrective-retry validation still applies to the result.
 */
function startingPlanSection(startingPlan: StartingPlan): string {
  return [
    `The workflow owner reviewed and saved this plan as version ${startingPlan.version}. Start from it: keep every task, dependency, worker choice, model choice, prompt and dynamic agent that still fits, and change only what you must.`,
    [
      `Change something only when:`,
      `- it is no longer valid against the lists above (a worker, tool, model or reusable dynamic agent that is gone), or`,
      `- the research goal above asks for something this plan does not cover, or no longer asks for something it does.`,
    ].join('\n'),
    `Keep the "id" of every task you keep. Keep every dynamic agent you keep with its name and definition exactly as saved; do not rename, reword or re-tool it, and do not swap it for a listed worker or a reusable dynamic agent while it still fits.`,
    JSON.stringify(startingPlan.plan, null, 2),
  ].join('\n\n');
}

export interface InvokeHarnessArgs {
  harnessArn: string;
  sessionId: string;
  text: string;
  /** Per-invocation system prompt override (SDK-native, D-04/D-19). */
  systemPrompt?: string;
  /** Per-invocation model override (admin model and/or extended thinking). */
  model?: ResolvedModelInvocation;
}

/**
 * Invoke a harness and yield text deltas as the model produces them. This
 * is the primitive behind both the buffered `invokeHarnessText` and the
 * API's streaming chat route (SSE over a Lambda response stream), so the
 * request shape and error handling live in exactly one place.
 */
export async function* invokeHarnessStream(
  args: InvokeHarnessArgs,
): AsyncGenerator<string, void, undefined> {
  const response = await client.send(
    new InvokeHarnessCommand({
      harnessArn: args.harnessArn,
      runtimeSessionId: args.sessionId,
      messages: [{ role: 'user', content: [{ text: args.text }] }],
      ...(args.systemPrompt
        ? { systemPrompt: [{ text: args.systemPrompt }] }
        : {}),
      ...(args.model
        ? { model: { bedrockModelConfig: toBedrockModelConfig(args.model) } }
        : {}),
    }),
  );
  for await (const event of response.stream ?? []) {
    if ('contentBlockDelta' in event) {
      const delta = (event.contentBlockDelta as { delta?: { text?: string } })
        ?.delta;
      if (delta?.text) {
        yield delta.text;
      }
    } else if ('runtimeClientError' in event) {
      const error = event.runtimeClientError as { message?: string };
      throw new Error(`Harness runtime error: ${error?.message ?? 'unknown'}`);
    }
  }
}

/** Invoke a harness and collect the streamed text content. */
export async function invokeHarnessText(args: InvokeHarnessArgs): Promise<string> {
  let collected = '';
  for await (const delta of invokeHarnessStream(args)) {
    collected += delta;
  }
  return collected;
}

/**
 * SDK model-override shape for a resolved model invocation. Thinking rides
 * on additionalParams (the harness Bedrock config has no first-class
 * thinking field). Two live findings shaped this:
 * 1. additionalParams entries are spread as TOP-LEVEL Converse request
 *    parameters (a bare `thinking` key fails with "Unknown parameter in
 *    input: thinking, must be one of: modelId, ...,
 *    additionalModelRequestFields, ..."), so the Anthropic block nests
 *    under additionalModelRequestFields.
 * 2. claude-*-5 models reject thinking.type "enabled"/budget_tokens with a
 *    ValidationException directing to type "adaptive" + output_config.effort.
 */
export function toBedrockModelConfig(
  model: ResolvedModelInvocation,
): HarnessBedrockModelConfig {
  return {
    modelId: model.modelId,
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
    ...(model.thinkingEffort
      ? {
          additionalParams: {
            additionalModelRequestFields: {
              thinking: { type: 'adaptive' },
              output_config: { effort: model.thinkingEffort },
            },
          },
        }
      : {}),
  };
}

/** Planners occasionally wrap JSON in markdown fences despite instructions. */
export function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/m.exec(trimmed);
  return match?.[1] ?? trimmed;
}
