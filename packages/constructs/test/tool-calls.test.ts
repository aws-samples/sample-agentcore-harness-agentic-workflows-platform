/**
 * Tool-call counts from harness session events (D-37), on a redacted
 * fixture shaped like the live ListEvents pages of the R-6 probe.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ListEventsCommand } from '@aws-sdk/client-bedrock-agentcore';
import {
  parseToolCalls,
  readToolCalls,
  taskToolCalls,
  type SessionEvent,
} from '../handlers-src/lib/tool-calls';

const fixture = JSON.parse(
  readFileSync(path.join(__dirname, 'fixtures', 'session-events.json'), 'utf8'),
) as { pages: Array<{ events: SessionEvent[]; nextToken?: string }> };
const allEvents = fixture.pages.flatMap((page) => page.events);

const EXPECTED = [
  { name: 'browser', calls: 1, errors: 1 },
  { name: 'code_interpreter', calls: 1, errors: 0 },
  { name: 'retrieve_context', calls: 1, errors: 0 },
  { name: 'tavily_search', calls: 2, errors: 0 },
];

/** A ListEvents stand-in serving the fixture's pages by nextToken. */
function pagedSend() {
  return vi.fn(async (command: ListEventsCommand) => {
    const token = command.input.nextToken;
    const index = token ? fixture.pages.findIndex((page) => page.nextToken === token) + 1 : 0;
    return fixture.pages[index]!;
  });
}

describe('parseToolCalls', () => {
  it('counts calls per tool, sorted by name', () => {
    expect(parseToolCalls(allEvents)).toEqual(EXPECTED);
  });

  it('strips the gateway target prefix from tool names', () => {
    const names = parseToolCalls(allEvents).map((entry) => entry.name);
    expect(names).toContain('tavily_search');
    expect(names.some((name) => name.includes('___'))).toBe(false);
  });

  it('keeps the harness-internal retrieve_context in the counts', () => {
    expect(parseToolCalls(allEvents)).toContainEqual({
      name: 'retrieve_context',
      calls: 1,
      errors: 0,
    });
  });

  it('counts a result with status error as an error', () => {
    expect(parseToolCalls(allEvents).find((entry) => entry.name === 'browser')).toEqual({
      name: 'browser',
      calls: 1,
      errors: 1,
    });
  });

  it('counts a dangling toolUse as a call with no error', () => {
    expect(parseToolCalls(allEvents).find((entry) => entry.name === 'code_interpreter')).toEqual({
      name: 'code_interpreter',
      calls: 1,
      errors: 0,
    });
  });

  it('counts a toolUseId seen twice once, and ignores blobs and unparsable turns', () => {
    expect(parseToolCalls([...allEvents, allEvents[1]!])).toEqual(EXPECTED);
    expect(parseToolCalls([{ payload: [{}] }, {}])).toEqual([]);
  });
});

describe('readToolCalls', () => {
  it('reads every page of the session as actor default', async () => {
    const send = pagedSend();
    const counts = await readToolCalls('dynamic_agent-REDACTED', 'run-0001-climate_risk', {
      signal: new AbortController().signal,
      send,
    });
    expect(counts).toEqual(EXPECTED);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![0].input).toEqual({
      memoryId: 'dynamic_agent-REDACTED',
      actorId: 'default',
      sessionId: 'run-0001-climate_risk',
      includePayloads: true,
      maxResults: 100,
    });
    expect(send.mock.calls[1]![0].input.nextToken).toBe('page-2');
  });

  it('gives up on a nextToken that never ends', async () => {
    const send = vi.fn(async () => ({ events: [], nextToken: 'again' }));
    await expect(
      readToolCalls('m', 's', { signal: new AbortController().signal, send }),
    ).rejects.toThrow(/more than 50 pages/);
  });
});

describe('taskToolCalls (best effort)', () => {
  const HARNESS = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/dynamic_agent-X';

  afterEach(() => {
    delete process.env.HARNESS_MEMORY_MAP;
    vi.restoreAllMocks();
  });

  it('looks the memory up by harness ARN', async () => {
    process.env.HARNESS_MEMORY_MAP = JSON.stringify({ [HARNESS]: 'dynamic_agent-REDACTED' });
    const send = pagedSend();
    await expect(taskToolCalls(HARNESS, 'run-0001-climate_risk', { send })).resolves.toEqual(
      EXPECTED,
    );
    expect(send.mock.calls[0]![0].input.memoryId).toBe('dynamic_agent-REDACTED');
  });

  it('returns undefined for no harness or a harness without a known memory', async () => {
    process.env.HARNESS_MEMORY_MAP = JSON.stringify({ [HARNESS]: 'dynamic_agent-REDACTED' });
    const send = pagedSend();
    await expect(taskToolCalls('', 's', { send })).resolves.toBeUndefined();
    await expect(taskToolCalls(undefined, 's', { send })).resolves.toBeUndefined();
    await expect(taskToolCalls('arn:other', 's', { send })).resolves.toBeUndefined();
    delete process.env.HARNESS_MEMORY_MAP;
    await expect(taskToolCalls(HARNESS, 's', { send })).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('returns undefined and warns when the read fails', async () => {
    process.env.HARNESS_MEMORY_MAP = JSON.stringify({ [HARNESS]: 'm' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const send = vi.fn(async () => {
      throw Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
    });
    await expect(taskToolCalls(HARNESS, 's', { send })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not authorized'));
  });

  it('stops waiting and aborts the read at the timeout', async () => {
    process.env.HARNESS_MEMORY_MAP = JSON.stringify({ [HARNESS]: 'm' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let signal: AbortSignal | undefined;
    const send = vi.fn((_command: ListEventsCommand, options: { abortSignal: AbortSignal }) => {
      signal = options.abortSignal;
      return new Promise<never>(() => undefined);
    });
    await expect(taskToolCalls(HARNESS, 's', { send, timeoutMs: 20 })).resolves.toBeUndefined();
    expect(signal?.aborted).toBe(true);
  });
});
