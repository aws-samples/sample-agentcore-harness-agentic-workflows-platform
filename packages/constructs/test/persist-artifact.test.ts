/**
 * PersistArtifact — the best-effort tool-call record (D-37) on the success
 * and failure paths, with DynamoDB, S3 and AgentCore Memory mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  putArtifactText: vi.fn(),
  agentcoreSend: vi.fn(),
}));

vi.mock('../handlers-src/lib/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/common')>();
  return {
    ...actual,
    ddb: { send: mocks.ddbSend },
    putArtifactText: mocks.putArtifactText,
  };
});
vi.mock('@aws-sdk/client-bedrock-agentcore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-bedrock-agentcore')>();
  return {
    ...actual,
    BedrockAgentCoreClient: class {
      send = mocks.agentcoreSend;
    },
  };
});

import { handler } from '../handlers-src/persist-artifact';

const RUN_ID = 'run-0001';
const DYNAMIC_ARN = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/dynamic_agent-X';
const REPORT_ARN = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/report_generator-Y';
const INVOCATION = {
  Output: { Message: { Role: 'assistant', Content: [{ Text: 'Findings.' }] } },
  Usage: { InputTokens: 10, OutputTokens: 5, TotalTokens: 15 },
};
const toolTurn = {
  payload: [
    {
      conversational: {
        content: {
          text: JSON.stringify({
            message: {
              role: 'assistant',
              content: [{ toolUse: { toolUseId: 't1', name: 'Target___tavily_search' } }],
            },
          }),
        },
      },
    },
  ],
};

type Command = { constructor: { name: string }; input: Record<string, unknown> };

function taskUpdates(): Array<Record<string, unknown>> {
  return mocks.ddbSend.mock.calls
    .map(([command]) => command as Command)
    .filter(
      (command) =>
        command.constructor.name === 'UpdateCommand' &&
        String((command.input.Key as { sk: string }).sk).startsWith('TASK#'),
    )
    .map((command) => command.input);
}

beforeEach(() => {
  process.env.TABLE_NAME = 'table';
  process.env.BUCKET_NAME = 'bucket';
  process.env.HARNESS_MEMORY_MAP = JSON.stringify({
    [DYNAMIC_ARN]: 'dynamic_agent-MEM',
    [REPORT_ARN]: 'report_generator-MEM',
  });
  mocks.ddbSend.mockReset().mockResolvedValue({});
  mocks.putArtifactText.mockReset().mockResolvedValue(undefined);
  mocks.agentcoreSend.mockReset().mockResolvedValue({ events: [toolTurn] });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.HARNESS_MEMORY_MAP;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const base = { runId: RUN_ID, workflowId: 'wf-1', taskId: 'climate_risk' };

describe('PersistArtifact tool calls (D-37)', () => {
  it('records the session tool calls with the success', async () => {
    await expect(
      handler({ ...base, harnessArn: DYNAMIC_ARN, invocation: INVOCATION }),
    ).resolves.toEqual({ status: 'succeeded' });
    const [update] = taskUpdates();
    expect(update!.UpdateExpression).toContain('toolCalls = :toolCalls');
    expect((update!.ExpressionAttributeValues as Record<string, unknown>)[':toolCalls']).toEqual([
      { name: 'tavily_search', calls: 1, errors: 0 },
    ]);
    const listEvents = mocks.agentcoreSend.mock.calls[0]![0] as Command;
    expect(listEvents.input).toMatchObject({
      memoryId: 'dynamic_agent-MEM',
      actorId: 'default',
      sessionId: `${RUN_ID}-climate_risk`,
    });
  });

  it('records the session tool calls with a failure', async () => {
    await expect(
      handler({ ...base, harnessArn: DYNAMIC_ARN, failure: { Error: 'States.TaskFailed' } }),
    ).resolves.toMatchObject({ status: 'failed' });
    const [update] = taskUpdates();
    expect(update!.UpdateExpression).toContain('#status = :failed');
    expect(update!.UpdateExpression).toContain('toolCalls = :toolCalls');
  });

  it('reads the report session under its -report id', async () => {
    await handler({ ...base, taskId: '__report', harnessArn: REPORT_ARN, invocation: INVOCATION });
    const listEvents = mocks.agentcoreSend.mock.calls[0]![0] as Command;
    expect(listEvents.input).toMatchObject({
      memoryId: 'report_generator-MEM',
      sessionId: `${RUN_ID}-report`,
    });
  });

  it('still persists, without toolCalls, when the read fails', async () => {
    mocks.agentcoreSend.mockRejectedValue(new Error('AccessDeniedException'));
    await expect(
      handler({ ...base, harnessArn: DYNAMIC_ARN, invocation: INVOCATION }),
    ).resolves.toEqual({ status: 'succeeded' });
    const [update] = taskUpdates();
    expect(update!.UpdateExpression).not.toContain('toolCalls');
    expect(update!.ExpressionAttributeValues).not.toHaveProperty(':toolCalls');
    expect(mocks.putArtifactText).toHaveBeenCalledOnce();
  });

  it('still records a failure, without toolCalls, when the read hangs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.agentcoreSend.mockImplementation(() => new Promise(() => undefined));
    const pending = handler({ ...base, harnessArn: DYNAMIC_ARN, failure: { Error: 'x' } });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({ status: 'failed' });
    expect(taskUpdates()[0]!.UpdateExpression).not.toContain('toolCalls');
  });

  it('skips the read for a failed PrepareTaskInput, a legacy payload or an ARN-only worker', async () => {
    await handler({ ...base, harnessArn: '', failure: { Error: 'x' } });
    await handler({ ...base, failure: { Error: 'x' } });
    await handler({ ...base, harnessArn: 'arn:aws:bedrock-agentcore:us-east-1:1:harness/byo', invocation: INVOCATION });
    expect(mocks.agentcoreSend).not.toHaveBeenCalled();
    for (const update of taskUpdates()) {
      expect(update.UpdateExpression).not.toContain('toolCalls');
    }
  });

  it('keeps the succeeded condition, so a retry after success stays deduped', async () => {
    mocks.ddbSend.mockImplementation(async (command: Command) => {
      if (command.constructor.name === 'UpdateCommand') {
        throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
      }
      return {};
    });
    await expect(
      handler({ ...base, harnessArn: DYNAMIC_ARN, invocation: INVOCATION }),
    ).resolves.toEqual({ status: 'succeeded', deduped: true });
    expect(taskUpdates()[0]!.ConditionExpression).toBe('#status <> :succeeded');
  });
});
