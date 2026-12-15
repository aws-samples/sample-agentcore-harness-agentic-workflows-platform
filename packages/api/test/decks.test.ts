/**
 * Slide deck routes (D-39) over the real router dispatch, with DynamoDB and
 * the Lambda async invoke mocked: feature flag, idempotency per report
 * version, stale-job replacement, validation, and a failed job start.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpEvent } from '../handlers-src/lib/http';
import { validateCreateDeck } from '../src/validation';

const mocks = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  lambdaSend: vi.fn(),
}));

vi.mock('../handlers-src/lib/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/common')>();
  return { ...actual, ddb: { send: mocks.ddbSend } };
});
vi.mock('@aws-sdk/client-lambda', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-lambda')>();
  return {
    ...actual,
    LambdaClient: class {
      send = mocks.lambdaSend;
    },
  };
});

import { handler } from '../handlers-src/api-router';

const RUN_ID = 'run-1234';
const WORKFLOW_ID = 'wf-1';

type Command = { constructor: { name: string }; input: Record<string, unknown> };

function event(method: string, path: string, body?: unknown): HttpEvent {
  return {
    rawPath: path,
    requestContext: {
      http: { method },
      authorizer: { jwt: { claims: { username: 'bob', sub: 'bob-sub-0001' } } },
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

const RUN = {
  runId: RUN_ID,
  workflowId: WORKFLOW_ID,
  status: 'succeeded',
  reportArtifactKey: `artifacts/${WORKFLOW_ID}/${RUN_ID}/report.v2.md`,
  reportVersions: [
    { version: 1, artifactKey: `artifacts/${WORKFLOW_ID}/${RUN_ID}/report.md`, savedAt: 't0' },
    { version: 2, artifactKey: `artifacts/${WORKFLOW_ID}/${RUN_ID}/report.v2.md`, savedAt: 't1' },
  ],
};

function routeDdb(handlers: {
  run?: () => unknown;
  deck?: () => unknown;
  query?: () => unknown;
  put?: (input: Record<string, unknown>) => unknown;
  update?: (input: Record<string, unknown>) => unknown;
}) {
  mocks.ddbSend.mockImplementation(async (command: Command) => {
    const name = command.constructor.name;
    const key = command.input.Key as { pk?: string; sk?: string } | undefined;
    if (name === 'GetCommand' && key?.sk === 'META') return handlers.run?.() ?? { Item: RUN };
    if (name === 'GetCommand' && key?.sk?.startsWith('DECK#')) return handlers.deck?.() ?? {};
    if (name === 'QueryCommand') return handlers.query?.() ?? { Items: [] };
    if (name === 'PutCommand') return handlers.put?.(command.input) ?? {};
    if (name === 'UpdateCommand') return handlers.update?.(command.input) ?? {};
    throw new Error(`unexpected ddb command ${name}`);
  });
}

function puts(): Array<Record<string, unknown>> {
  return mocks.ddbSend.mock.calls
    .map(([command]) => command as Command)
    .filter((command) => command.constructor.name === 'PutCommand')
    .map((command) => command.input);
}

const conditionalFailure = () =>
  Promise.reject(Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' }));

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TABLE_NAME = 'table';
  process.env.BUCKET_NAME = 'bucket';
  process.env.DECK_JOB_FUNCTION_NAME = 'deck-job-fn';
  mocks.lambdaSend.mockResolvedValue({ StatusCode: 202 });
  routeDdb({});
});

describe('GET /runs/{runId}/decks', () => {
  it('lists the run’s decks oldest version first and reports the feature on', async () => {
    routeDdb({
      query: () => ({
        Items: [
          { pk: `RUN#${RUN_ID}`, sk: 'DECK#v000002', entity: 'DECK', runId: RUN_ID, version: 2, status: 'running', jobId: 'j2' },
          { pk: `RUN#${RUN_ID}`, sk: 'DECK#v000001', entity: 'DECK', runId: RUN_ID, version: 1, status: 'succeeded', jobId: 'j1' },
        ],
      }),
    });
    const response = await handler(event('GET', `/runs/${RUN_ID}/decks`));
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.enabled).toBe(true);
    expect(body.decks.map((deck: { version: number }) => deck.version)).toEqual([1, 2]);
    expect(body.decks[0]).not.toHaveProperty('pk');
    const query = mocks.ddbSend.mock.calls
      .map(([command]) => command as Command)
      .find((command) => command.constructor.name === 'QueryCommand')!;
    expect(query.input.ExpressionAttributeValues).toEqual({ ':pk': `RUN#${RUN_ID}`, ':sk': 'DECK#' });
  });

  it('reports the feature off when no deck job is deployed', async () => {
    delete process.env.DECK_JOB_FUNCTION_NAME;
    const response = await handler(event('GET', `/runs/${RUN_ID}/decks`));
    expect(JSON.parse(response.body)).toEqual({ enabled: false, decks: [] });
  });

  it('404s an unknown run', async () => {
    routeDdb({ run: () => ({ Item: undefined }) });
    const response = await handler(event('GET', `/runs/${RUN_ID}/decks`));
    expect(response.statusCode).toBe(404);
  });
});

describe('POST /runs/{runId}/decks', () => {
  it('creates a pending record and starts the job asynchronously (202)', async () => {
    const response = await handler(event('POST', `/runs/${RUN_ID}/decks`, { version: 2 }));
    expect(response.statusCode).toBe(202);
    const body = JSON.parse(response.body);
    expect(body.deck).toMatchObject({ runId: RUN_ID, version: 2, status: 'pending', requestedBy: 'bob' });

    const [put] = puts();
    expect(put!.Item).toMatchObject({ pk: `RUN#${RUN_ID}`, sk: 'DECK#v000002', entity: 'DECK' });
    expect(put!.ConditionExpression).toContain('attribute_not_exists(pk)');
    expect(put!.ConditionExpression).toContain('#status = :failed');
    expect(put!.ConditionExpression).toContain('createdAt < :stale');

    expect(mocks.lambdaSend).toHaveBeenCalledTimes(1);
    const invoke = (mocks.lambdaSend.mock.calls[0]![0] as Command).input;
    expect(invoke.FunctionName).toBe('deck-job-fn');
    expect(invoke.InvocationType).toBe('Event');
    expect(JSON.parse(String(invoke.Payload))).toEqual({
      runId: RUN_ID,
      version: 2,
      jobId: body.deck.jobId,
    });
  });

  it('allows replacing a pending/running record only after the stale window', async () => {
    const before = Date.now();
    await handler(event('POST', `/runs/${RUN_ID}/decks`, { version: 1 }));
    const stale = String((puts()[0]!.ExpressionAttributeValues as Record<string, unknown>)[':stale']);
    const minutes = (before - Date.parse(stale)) / 60_000;
    expect(minutes).toBeGreaterThan(14.9);
    expect(minutes).toBeLessThan(15.1);
  });

  it('returns the existing deck (200) without starting a job when one is live or done', async () => {
    routeDdb({
      put: conditionalFailure,
      deck: () => ({
        Item: { pk: `RUN#${RUN_ID}`, sk: 'DECK#v000002', runId: RUN_ID, version: 2, status: 'succeeded', jobId: 'j1', artifactKey: 'k' },
      }),
    });
    const response = await handler(event('POST', `/runs/${RUN_ID}/decks`, { version: 2 }));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).deck).toMatchObject({ status: 'succeeded', jobId: 'j1' });
    expect(mocks.lambdaSend).not.toHaveBeenCalled();
  });

  it('validates the body, the report and the version', async () => {
    expect((await handler(event('POST', `/runs/${RUN_ID}/decks`, { version: 'two' }))).statusCode).toBe(400);
    expect((await handler(event('POST', `/runs/${RUN_ID}/decks`, { version: 3 }))).statusCode).toBe(404);
    routeDdb({ run: () => ({ Item: { ...RUN, reportArtifactKey: undefined, reportVersions: undefined } }) });
    expect((await handler(event('POST', `/runs/${RUN_ID}/decks`, { version: 1 }))).statusCode).toBe(409);
    expect(mocks.lambdaSend).not.toHaveBeenCalled();
  });

  it('accepts version 1 of a never-edited run', async () => {
    routeDdb({ run: () => ({ Item: { ...RUN, reportArtifactKey: 'artifacts/wf-1/run-1234/report.md', reportVersions: undefined } }) });
    const response = await handler(event('POST', `/runs/${RUN_ID}/decks`, { version: 1 }));
    expect(response.statusCode).toBe(202);
  });

  it('503s when the feature is not deployed', async () => {
    delete process.env.DECK_JOB_FUNCTION_NAME;
    const response = await handler(event('POST', `/runs/${RUN_ID}/decks`, { version: 1 }));
    expect(response.statusCode).toBe(503);
    expect(puts()).toEqual([]);
  });

  it('marks the record failed (retryable) when the job cannot be started', async () => {
    mocks.lambdaSend.mockRejectedValue(new Error('TooManyRequestsException'));
    const updates: Array<Record<string, unknown>> = [];
    routeDdb({ update: (input) => updates.push(input) });
    const response = await handler(event('POST', `/runs/${RUN_ID}/decks`, { version: 2 }));
    expect(response.statusCode).toBe(502);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.ConditionExpression).toBe('jobId = :jobId');
    expect(updates[0]!.ExpressionAttributeValues).toMatchObject({ ':failed': 'failed' });
  });
});

describe('validateCreateDeck', () => {
  it('accepts a positive integer version only', () => {
    expect(validateCreateDeck({ version: 3 })).toEqual({ ok: true, value: { version: 3 } });
    for (const body of [{}, { version: 0 }, { version: 1.5 }, { version: '1' }, null]) {
      expect(validateCreateDeck(body).ok).toBe(false);
    }
  });
});
