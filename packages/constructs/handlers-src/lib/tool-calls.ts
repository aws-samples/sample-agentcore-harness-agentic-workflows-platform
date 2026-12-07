/**
 * Per-task tool-call counts from the task's harness session (D-37).
 *
 * The harness writes every conversation turn of a session to its managed
 * memory as a short-term event under actor `default`. Assistant turns carry
 * `toolUse` blocks (tool name, toolUseId); the following user turns carry
 * `toolResult` blocks (toolUseId, status success | error). One data-plane
 * ListEvents read of the task's own session therefore lists exactly the
 * tools that task called, on every attempt (retries reuse the session).
 *
 * Event shape verified live (2026-12-07 probe): `payload[].conversational
 * .content.text` is a JSON string `{"message":{"role","content":[...]}}`;
 * `payload[].blob` holds agent state and is skipped.
 */
import {
  BedrockAgentCoreClient,
  ListEventsCommand,
  type ListEventsCommandOutput,
} from '@aws-sdk/client-bedrock-agentcore';
import { normalizeToolName, type ToolCallCount } from '@agentic-platform/plan-schema';

const client = new BedrockAgentCoreClient({});

/** The interpreter never passes an actor id, so the harness uses this one. */
export const SESSION_ACTOR_ID = 'default';
/** Whole-read budget; the persist step must not wait longer for counts. */
export const TOOL_CALLS_TIMEOUT_MS = 5_000;
/** Guard against a nextToken that never ends (100 events per page). */
const MAX_PAGES = 50;

/** The parts of a memory event the parser reads. */
export interface SessionEvent {
  payload?: Array<{ conversational?: { content?: { text?: string } } }>;
}

type Send = (
  command: ListEventsCommand,
  options: { abortSignal: AbortSignal },
) => Promise<Pick<ListEventsCommandOutput, 'events' | 'nextToken'>>;

/**
 * Count tool calls in a session's events, sorted by tool name. A call is a
 * distinct toolUseId; an error is a call whose result has status `error`. A
 * call without a result (the task timed out or hit its iteration limit)
 * counts as a call, not an error. Unparsable turns are skipped.
 */
export function parseToolCalls(events: readonly SessionEvent[]): ToolCallCount[] {
  const names = new Map<string, string>();
  const failed = new Set<string>();
  let anonymous = 0;
  for (const event of events) {
    for (const part of event.payload ?? []) {
      const text = part.conversational?.content?.text;
      if (typeof text !== 'string') continue;
      for (const block of contentBlocks(text)) {
        const toolUse = block.toolUse as { toolUseId?: unknown; name?: unknown } | undefined;
        if (toolUse && typeof toolUse.name === 'string' && toolUse.name) {
          const id =
            typeof toolUse.toolUseId === 'string' ? toolUse.toolUseId : `#${anonymous++}`;
          names.set(id, normalizeToolName(toolUse.name));
        }
        const toolResult = block.toolResult as
          | { toolUseId?: unknown; status?: unknown }
          | undefined;
        if (
          toolResult &&
          typeof toolResult.toolUseId === 'string' &&
          toolResult.status === 'error'
        ) {
          failed.add(toolResult.toolUseId);
        }
      }
    }
  }
  const counts = new Map<string, ToolCallCount>();
  for (const [id, name] of names) {
    const entry = counts.get(name) ?? { name, calls: 0, errors: 0 };
    entry.calls += 1;
    if (failed.has(id)) entry.errors += 1;
    counts.set(name, entry);
  }
  return [...counts.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function contentBlocks(text: string): Array<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const message =
    (parsed as { message?: unknown } | null)?.message ?? (parsed as unknown);
  const content = (message as { content?: unknown } | null)?.content;
  return Array.isArray(content)
    ? content.filter((block): block is Record<string, unknown> =>
        typeof block === 'object' && block !== null,
      )
    : [];
}

/** Read every event of one session (paginated) and count its tool calls. */
export async function readToolCalls(
  memoryId: string,
  sessionId: string,
  options: { signal: AbortSignal; send?: Send },
): Promise<ToolCallCount[]> {
  const send: Send = options.send ?? ((command, opts) => client.send(command, opts));
  const events: SessionEvent[] = [];
  let nextToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await send(
      new ListEventsCommand({
        memoryId,
        actorId: SESSION_ACTOR_ID,
        sessionId,
        includePayloads: true,
        maxResults: 100,
        ...(nextToken ? { nextToken } : {}),
      }),
      { abortSignal: options.signal },
    );
    events.push(...((response.events ?? []) as SessionEvent[]));
    nextToken = response.nextToken;
    if (!nextToken) {
      return parseToolCalls(events);
    }
  }
  throw new Error(`session ${sessionId} has more than ${MAX_PAGES} pages of events`);
}

/**
 * Best effort: the tool calls of a task's session, or undefined when the
 * harness has no known memory (ARN-only worker, no session ran) or the read
 * fails or exceeds TOOL_CALLS_TIMEOUT_MS. Never throws.
 */
export async function taskToolCalls(
  harnessArn: string | undefined,
  sessionId: string,
  options: { send?: Send; timeoutMs?: number } = {},
): Promise<ToolCallCount[] | undefined> {
  if (!harnessArn) return undefined;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const map = JSON.parse(process.env.HARNESS_MEMORY_MAP ?? '{}') as Record<string, string>;
    const memoryId = map[harnessArn];
    if (!memoryId) return undefined;
    const timeoutMs = options.timeoutMs ?? TOOL_CALLS_TIMEOUT_MS;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    return await Promise.race([
      readToolCalls(memoryId, sessionId, { signal: controller.signal, send: options.send }),
      timeout,
    ]);
  } catch (error) {
    console.warn(
      `tool calls not recorded for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
