/**
 * Typed API client. Attaches the Cognito id token; 401s clear
 * the session and bounce to login.
 */
import type {
  CatalogAgentRecord,
  DeckRecord,
  DynamicAgent,
  DynamicAgentChange,
  PlanDocument,
  PlanDraftProgress,
  ToolCallCount,
} from '@agentic-platform/plan-schema';
import { currentToken, signOut } from './auth';
import { loadConfig } from './config';
import type { CatalogAgentBody } from './dynamicAgents';
import { readSseEvents } from './sse';

export type { DeckRecord, DynamicAgent, DynamicAgentChange, ToolCallCount };
/** A promoted dynamic agent as GET /settings returns it (D-34). */
export type CatalogAgent = CatalogAgentRecord;

export type FailurePolicy = 'contain' | 'fail-fast' | 'retry-run';

export interface WorkflowSummary {
  workflowId: string;
  name: string;
  goal: string;
  planMode: 'static' | 'replan-each-run';
  failurePolicy?: FailurePolicy;
  maxAttempts?: number;
  latestVersion: number;
  schedule?: { expression: string; enabled: boolean };
  createdAt: string;
  createdBy?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface CatalogModelEntry {
  modelId: string;
  description?: string;
}

/** Per-agent runtime config: deployed defaults + admin override (D-19). */
export interface AgentConfig {
  name: string;
  description?: string;
  defaultInstructions: string;
  defaultModelId: string;
  /** Deployed output-token cap (limits.maxTokens). */
  defaultMaxTokens?: number;
  /** Deployed adaptive-thinking effort (planner). */
  defaultThinkingEffort?: 'low' | 'medium' | 'high';
  /** Deployed tool surface: gateway tools + 'browser'/'code_interpreter'. */
  defaultTools?: string[];
  instructionsOverride?: string;
  /** Admin-set model replacing the deployed default. */
  modelOverride?: string;
  /** Admin-set thinking effort; 'off' disables; absent = deployed default. */
  thinkingEffortOverride?: 'off' | 'low' | 'medium' | 'high';
  updatedAt?: string;
  updatedBy?: string;
}

export interface OrgSettings {
  modelCatalog?: CatalogModelEntry[];
  /** Report chat conversation limit in turns; absent = platform default (100). */
  chatMaxTurns?: number;
  updatedAt?: string;
  updatedBy?: string;
}

/** Tri-state org settings patch: undefined = untouched, null = restore default. */
export interface OrgSettingsPatch {
  modelCatalog?: CatalogModelEntry[] | null;
  chatMaxTurns?: number | null;
}

export interface SettingsResponse {
  agents: AgentConfig[];
  org: OrgSettings;
  deployedModelCatalog: CatalogModelEntry[];
  isAdmin: boolean;
  /** Optional so an API without dynamic agents still renders. */
  dynamicAgentsEnabled?: boolean;
  /** Tools a dynamic agent's advisory `tools` list may name. */
  dynamicAgentTools?: string[];
  /** Promoted dynamic agents, every status, sorted by name. */
  dynamicAgentCatalog?: CatalogAgent[];
}

export interface RunSummary {
  runId: string;
  workflowId: string;
  planVersion: number;
  status: 'running' | 'succeeded' | 'partial' | 'failed';
  trigger: 'schedule' | 'manual';
  startedAt: string;
  finishedAt?: string;
  /**
   * The planner wrote this run's plan at run time; `planVersion` is then the
   * workflow's latest saved version when the run started. Absent on runs
   * listed before the runs list carried it.
   */
  replanned?: boolean;
  /** Saved plan version the run-time replan started from (D-36). */
  startingPlanVersion?: number;
}

export interface RunDetail extends RunSummary {
  goal?: string;
  /** Planner attempts of the run-time replan (absent on older runs). */
  plannerAttempts?: number;
  /** Saved dynamic agents the replan changed or dropped, and ones it added. */
  dynamicAgentChanges?: DynamicAgentChange[];
  tokensInputTotal?: number;
  tokensOutputTotal?: number;
  /** Latest report version's key. */
  reportArtifactKey?: string;
  /** Edit history (absent until the first user edit; v1 is implied). */
  reportVersions?: ReportVersion[];
  /** Dynamic agents defined by the plan this run executed. */
  dynamicAgents?: DynamicAgent[];
  /** Worker of each plan task, keyed by task id. */
  taskWorkers?: Record<string, string>;
}

export interface TaskView {
  taskId: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';
  statusReason?: string;
  artifactKey?: string;
  tokens?: { inputTokens: number; outputTokens: number };
  /** Tools the task's session called, every attempt (D-37); absent on older runs. */
  toolCalls?: ToolCallCount[];
  startedAt?: string;
  finishedAt?: string;
}

/**
 * A section-scoped edit the report assistant proposes. `heading` is an
 * existing heading line in the report; `newMarkdown` is the complete
 * replacement for that section (starting with its heading). Validated
 * server-side against the current report, so it always splices.
 */
export interface ProposedEdit {
  heading: string;
  newMarkdown: string;
  rationale?: string;
}

/** A single turn in a report-chat conversation. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /**
   * Assistant turns only: applicable section edits, all proposed at once
   * (one per distinct section). The user accepts or keeps current per section.
   */
  proposedEdits?: ProposedEdit[];
  /** Assistant turns only: why a returned proposal (or part) was dropped. */
  proposalIssue?: string;
}

/** One saved revision of a run's report (v1 = the generated original). */
export interface ReportVersion {
  version: number;
  artifactKey: string;
  savedAt: string;
  savedBy?: string;
  note?: string;
}

export interface PlanDraftJob {
  jobId: string;
  workflowId: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  draft?: PlanDocument;
  issues?: string[];
  attempts?: number;
  /** Live drafting progress, written by the planner job as it streams. */
  progress?: PlanDraftProgress;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly issues?: string[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const config = await loadConfig();
  const token = currentToken();
  if (!token) {
    signOut();
    window.location.assign('/login');
    throw new ApiError(401, 'not signed in');
  }
  const response = await fetch(`${config.apiUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status === 401) {
    // Session expired server-side: clear it and let the login page explain why.
    signOut();
    window.location.assign('/login?expired=1');
  }
  const payload = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  if (!response.ok) {
    throw new ApiError(
      response.status,
      typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`,
      Array.isArray(payload.issues) ? (payload.issues as string[]) : undefined,
    );
  }
  return payload as T;
}

/** Lowercase hex SHA-256 of a string (the SigV4 payload-hash format). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ChatReply {
  message: ChatMessage;
  reportVersion: number;
}

type StreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'status'; phase: 'drafting-edit'; sections?: string[] }
  | ({ type: 'done' } & ChatReply)
  | { type: 'error'; status: number; error: string };

export type ChatStreamPhase = 'drafting-edit';

export interface ChatStreamStatus {
  phase: ChatStreamPhase;
  /** Section titles the model has started so far (grows as drafting proceeds). */
  sections: string[];
}

export interface ChatStreamCallbacks {
  onDelta: (text: string) => void;
  /** Server-side phase changes (e.g. visible text paused while an edit drafts). */
  onStatus?: (status: ChatStreamStatus) => void;
}

/**
 * Identifies one chat thread so every turn reuses a single harness runtime
 * session (D-33): a fresh session frequently waits 40s+ for a cold container,
 * a reused one answers in ~3s. `sessionTurn` 0 tells the server this turn must
 * carry the grounding; later turns rely on what the session already holds.
 */
export interface ChatConversation {
  id: string;
  sessionTurn: number;
  /**
   * Report version this session was grounded with. The server re-grounds if
   * it disagrees with the current version, so a save we have not noticed
   * cannot leave the assistant answering from a stale report.
   */
  groundedVersion?: number;
}

function conversationBody(
  conversation: ChatConversation | undefined,
): Record<string, string | number> {
  return conversation
    ? {
        conversationId: conversation.id,
        sessionTurn: conversation.sessionTurn,
        ...(conversation.groundedVersion !== undefined
          ? { groundedVersion: conversation.groundedVersion }
          : {}),
      }
    : {};
}

/**
 * Silence longer than this aborts the stream. The server writes an SSE
 * keepalive every 10s while the model works, so a full minute with no bytes
 * means the connection is genuinely dead, not slow.
 */
const STREAM_STALL_MS = 60_000;

/**
 * Streaming report chat (D-30). Prefers the response-streaming Function URL
 * when the deployment provides one, calling `onDelta` with visible text as
 * it arrives and resolving with the final reply (which carries any edit
 * proposal). Falls back to the buffered API route when no stream URL is
 * configured or the stream fails before producing any text — so older
 * deployments keep working and a transient stream failure still answers.
 */
export async function chatAboutReportStream(
  runId: string,
  messages: ChatMessage[],
  callbacks: ChatStreamCallbacks | ((text: string) => void),
  externalSignal?: AbortSignal,
  conversation?: ChatConversation,
): Promise<ChatReply> {
  const { onDelta, onStatus } =
    typeof callbacks === 'function' ? { onDelta: callbacks, onStatus: undefined } : callbacks;
  // Stall watchdog: abort if NOTHING (not even a keepalive) arrives for a
  // while, so a dead connection surfaces as an error instead of a spinner
  // that never ends.
  const controller = new AbortController();
  const signal = controller.signal;
  let stalled = false;
  let watchdog: number | undefined;
  const armWatchdog = () => {
    if (watchdog !== undefined) window.clearTimeout(watchdog);
    watchdog = window.setTimeout(() => {
      stalled = true;
      controller.abort();
    }, STREAM_STALL_MS);
  };
  const disarm = () => {
    if (watchdog !== undefined) window.clearTimeout(watchdog);
  };
  externalSignal?.addEventListener('abort', () => controller.abort(), { once: true });
  const config = await loadConfig();
  const wire = messages.map(({ role, content }) => ({ role, content }));
  if (!config.chatStreamUrl) {
    return api.chatAboutReport(runId, messages, conversation);
  }
  const token = currentToken();
  if (!token) {
    signOut();
    window.location.assign('/login');
    throw new ApiError(401, 'not signed in');
  }
  // Relative ('/chat') = same-origin behavior on the SPA's CloudFront
  // distribution (the deployed default); absolute = a direct URL.
  const base = new URL(config.chatStreamUrl, window.location.origin).toString().replace(/\/$/, '');
  const body = JSON.stringify({ messages: wire, ...conversationBody(conversation) });
  let response: Response;
  armWatchdog();
  try {
    response = await fetch(`${base}/runs/${encodeURIComponent(runId)}/chat`, {
      method: 'POST',
      headers: {
        // NOT `authorization`: CloudFront Origin Access Control replaces that
        // header with its own SigV4 signature on the way to the origin, so
        // the Cognito token rides in a custom header the handler reads.
        'x-agentic-token': token,
        'content-type': 'application/json',
        // OAC signs origin requests with SigV4; for bodied requests it needs
        // the payload hash from the viewer or the origin rejects it.
        'x-amz-content-sha256': await sha256Hex(body),
      },
      body,
      signal,
    });
  } catch (e) {
    disarm();
    if (stalled) {
      throw new ApiError(504, 'the report assistant did not respond — please try again');
    }
    if (externalSignal?.aborted) throw e;
    // Network-level failure before any bytes: fall back to the API route.
    return api.chatAboutReport(runId, messages, conversation);
  }
  if (response.status === 401) {
    signOut();
    window.location.assign('/login?expired=1');
    throw new ApiError(401, 'session expired');
  }
  if (!response.ok) {
    // The pre-stream failure path returns plain JSON with the same status
    // semantics as the API route (400/404/409/503) — surface it directly.
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    throw new ApiError(
      response.status,
      typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`,
    );
  }
  if (!response.body) {
    return api.chatAboutReport(runId, messages, conversation);
  }
  // A 200 that is not an event stream is the SPA's 403/404 → index.html
  // rewrite catching a chat-origin error (CloudFront error responses are
  // distribution-wide). The buffered route reports the real status; say why
  // we went there so a broken streaming path is visible, not silent.
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('text/event-stream')) {
    disarm();
    console.warn(
      `report chat: streaming endpoint answered ${response.status} ${contentType || '(no content-type)'} instead of text/event-stream — falling back to the buffered route`,
    );
    return api.chatAboutReport(runId, messages, conversation);
  }
  let sawDelta = false;
  try {
    // Every raw chunk (including comment-only keepalives) re-arms the watchdog.
    for await (const data of readSseEvents(response.body, armWatchdog)) {
      let event: StreamEvent;
      try {
        event = JSON.parse(data) as StreamEvent;
      } catch {
        continue;
      }
      if (event.type === 'delta') {
        sawDelta = true;
        onDelta(event.text);
      } else if (event.type === 'status') {
        onStatus?.({ phase: event.phase, sections: event.sections ?? [] });
      } else if (event.type === 'done') {
        const { type: _type, ...reply } = event;
        return reply;
      } else if (event.type === 'error') {
        throw new ApiError(event.status, event.error);
      }
    }
  } catch (e) {
    if (stalled) {
      throw new ApiError(
        504,
        sawDelta
          ? 'the answer stalled mid-stream — please try again'
          : 'the report assistant did not respond — please try again',
      );
    }
    throw e;
  } finally {
    disarm();
  }
  // Stream ended without a `done` event.
  if (!sawDelta) {
    return api.chatAboutReport(runId, messages, conversation);
  }
  throw new ApiError(502, 'the answer stream ended unexpectedly — please try again');
}

export const api = {
  listWorkflows: () =>
    request<{ workflows: WorkflowSummary[] }>('GET', '/workflows'),
  createWorkflow: (input: {
    name: string;
    goal: string;
    planMode: 'static' | 'replan-each-run';
  }) => request<{ workflowId: string }>('POST', '/workflows', input),
  getWorkflow: (workflowId: string) =>
    request<{ workflow: WorkflowSummary; plan: PlanDocument | null }>(
      'GET',
      `/workflows/${workflowId}`,
    ),
  updateWorkflow: (
    workflowId: string,
    input: {
      name?: string;
      goal?: string;
      planMode?: 'static' | 'replan-each-run';
      failurePolicy?: FailurePolicy;
      maxAttempts?: number;
    },
  ) =>
    request<{ workflow: WorkflowSummary }>(
      'PUT',
      `/workflows/${workflowId}`,
      input,
    ),
  deleteWorkflow: (workflowId: string) =>
    request<{
      workflowId: string;
      deleted: { items: number; runs: number };
      scheduleDeleted: boolean;
    }>('DELETE', `/workflows/${workflowId}`),
  createPlanDraft: (workflowId: string) =>
    request<{ jobId: string }>('POST', `/workflows/${workflowId}/plan-drafts`),
  getPlanDraft: (jobId: string) =>
    request<PlanDraftJob>('GET', `/plan-drafts/${jobId}`),
  savePlan: (workflowId: string, plan: PlanDocument) =>
    request<{ version: number }>('PUT', `/workflows/${workflowId}/plan`, { plan }),
  putSchedule: (workflowId: string, expression: string, enabled: boolean) =>
    request<{ schedule: { expression: string; enabled: boolean } }>(
      'PUT',
      `/workflows/${workflowId}/schedule`,
      { expression, enabled },
    ),
  runNow: (workflowId: string) =>
    request<{ executionArn: string }>('POST', `/workflows/${workflowId}/run`),
  listRuns: (workflowId: string) =>
    request<{ runs: RunSummary[] }>('GET', `/workflows/${workflowId}/runs`),
  getRun: (runId: string) =>
    request<{ run: RunDetail; tasks: TaskView[] }>('GET', `/runs/${runId}`),
  getArtifactUrl: (runId: string, key: string) =>
    request<{ url: string }>(
      'GET',
      `/runs/${runId}/artifact-url?key=${encodeURIComponent(key)}`,
    ),
  /**
   * Slide decks for a run, one per report version (D-39), plus whether the
   * deployment has the deck generator at all (the button hides when not).
   */
  listDecks: (runId: string) =>
    request<{ enabled: boolean; decks: DeckRecord[] }>('GET', `/runs/${runId}/decks`),
  /**
   * Start building a deck from one report version. 202 starts a job; 200
   * returns the deck that already exists (or is already being built).
   */
  createDeck: (runId: string, version: number) =>
    request<{ deck: DeckRecord }>('POST', `/runs/${runId}/decks`, { version }),
  /**
   * Ask a question about a run's generated report. Stateless: send the whole
   * conversation (oldest first); the final turn must be the user's question.
   * Returns the assistant's answer, grounded in the report.
   */
  chatAboutReport: (
    runId: string,
    messages: ChatMessage[],
    conversation?: ChatConversation,
  ) =>
    request<{ message: ChatMessage; reportVersion: number }>(
      'POST',
      `/runs/${runId}/chat`,
      // Only role/content travel; proposals are server-derived.
      {
        messages: messages.map(({ role, content }) => ({ role, content })),
        ...conversationBody(conversation),
      },
    ),
  /**
   * Save an edited report as a new version (owner or admin). `baseVersion`
   * is the version the user edited from; a 409 means it moved on.
   */
  putReport: (
    runId: string,
    input: { markdown: string; baseVersion: number; note?: string },
  ) =>
    request<{
      version: ReportVersion;
      reportArtifactKey: string;
      reportVersions: ReportVersion[];
    }>('PUT', `/runs/${runId}/report`, input),
  // Runtime configuration (D-19): prompts + org settings.
  getSettings: () => request<SettingsResponse>('GET', '/settings'),
  putAgentConfig: (
    agentName: string,
    patch: {
      /** undefined = leave unchanged; null = restore deployed default. */
      instructionsOverride?: string | null;
      modelOverride?: string | null;
      /** 'off' disables thinking; null restores the deployed default. */
      thinkingEffortOverride?: 'off' | 'low' | 'medium' | 'high' | null;
    },
  ) =>
    request<{ name: string }>(
      'PUT',
      `/settings/agents/${encodeURIComponent(agentName)}`,
      patch,
    ),
  putOrgSettings: (patch: OrgSettingsPatch) =>
    request<OrgSettingsPatch & { verified?: boolean }>('PUT', '/settings/org', patch),
  /**
   * Promote a plan's dynamic agent into the catalog (body carries `source`),
   * or edit/restore a catalog agent (body carries `baseVersion`). Admin only.
   */
  putCatalogAgent: (name: string, body: CatalogAgentBody) =>
    request<CatalogAgent>(
      'PUT',
      `/settings/dynamic-agents/${encodeURIComponent(name)}`,
      body,
    ),
  /** Retire a catalog agent (kept for history; restore with putCatalogAgent). */
  retireCatalogAgent: (name: string) =>
    request<{ name: string; status: 'retired' }>(
      'DELETE',
      `/settings/dynamic-agents/${encodeURIComponent(name)}`,
    ),
};
