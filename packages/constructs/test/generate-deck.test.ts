/**
 * GenerateDeck (D-39) with DynamoDB, S3 and the harness mocked: the happy
 * path, the repair turn, a deck that stays invalid, a superseded job, a
 * missing report version, admin overrides, and faithfulness warnings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { REPORT_MARKDOWN, VALID_OUTLINE } from './fixtures/deck';

const mocks = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  s3Send: vi.fn(),
  getArtifactText: vi.fn(),
  invokeHarnessText: vi.fn(),
  loadAgentConfig: vi.fn(),
}));

vi.mock('../handlers-src/lib/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/common')>();
  return {
    ...actual,
    ddb: { send: mocks.ddbSend },
    s3: { send: mocks.s3Send },
    getArtifactText: mocks.getArtifactText,
  };
});
vi.mock('../handlers-src/lib/planner-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/planner-client')>();
  return { ...actual, invokeHarnessText: mocks.invokeHarnessText };
});
vi.mock('../handlers-src/lib/runtime-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/runtime-config')>();
  return { ...actual, loadAgentConfig: mocks.loadAgentConfig };
});

import { deckSessionId, handler, loadDeckTheme, userMessage } from '../handlers-src/generate-deck';

const RUN_ID = 'run-0001';
const JOB = { runId: RUN_ID, version: 2, jobId: 'job-abc' };
const HARNESS_ARN = 'arn:aws:bedrock-agentcore:ap-southeast-2:123456789012:harness/deck_generator-X';
const RUN_ITEM = {
  runId: RUN_ID,
  workflowId: 'wf-1',
  reportArtifactKey: 'artifacts/wf-1/run-0001/report.v2.md',
  reportVersions: [
    { version: 1, artifactKey: 'artifacts/wf-1/run-0001/report.md', savedAt: 't0' },
    { version: 2, artifactKey: 'artifacts/wf-1/run-0001/report.v2.md', savedAt: 't1' },
  ],
};

type Command = { constructor: { name: string }; input: Record<string, unknown> };

function deckUpdates(): Array<Record<string, unknown>> {
  return mocks.ddbSend.mock.calls
    .map(([command]) => command as Command)
    .filter((command) => command.constructor.name === 'UpdateCommand')
    .map((command) => command.input);
}

/** The SET values of the n-th deck update, keyed by attribute name. */
function updateFields(index: number): Record<string, unknown> {
  const update = deckUpdates()[index]!;
  const names = update.ExpressionAttributeNames as Record<string, string>;
  const values = update.ExpressionAttributeValues as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const assignment of String(update.UpdateExpression).replace(/^SET /, '').split(', ')) {
    const [name, value] = assignment.split(' = ');
    fields[names[name!]!] = values[value!];
  }
  return fields;
}

function puts(): Array<Record<string, unknown>> {
  return mocks.s3Send.mock.calls
    .map(([command]) => command as Command)
    .filter((command) => command.constructor.name === 'PutObjectCommand')
    .map((command) => command.input);
}

beforeEach(() => {
  process.env.TABLE_NAME = 'table';
  process.env.BUCKET_NAME = 'bucket';
  process.env.DECK_HARNESS_ARN = HARNESS_ARN;
  mocks.ddbSend.mockImplementation(async (command: Command) => {
    if (command.constructor.name === 'GetCommand') {
      return { Item: RUN_ITEM };
    }
    return {};
  });
  mocks.s3Send.mockResolvedValue({});
  mocks.getArtifactText.mockResolvedValue(REPORT_MARKDOWN);
  mocks.loadAgentConfig.mockResolvedValue({
    name: 'deck_generator',
    defaultInstructions: 'You make decks.',
    defaultModelId: 'model/default',
    defaultMaxTokens: 8192,
  });
});

afterEach(() => {
  vi.resetAllMocks();
});

describe('GenerateDeck handler', () => {
  it('claims the job, renders the deck, writes both artifacts and records success', async () => {
    mocks.invokeHarnessText.mockResolvedValueOnce(VALID_OUTLINE);
    await handler(JOB);

    // Claim: pending → running, guarded by this job's id.
    const claim = deckUpdates()[0]!;
    expect(claim.Key).toEqual({ pk: 'RUN#run-0001', sk: 'DECK#v000002' });
    expect(claim.ConditionExpression).toBe('#jobId = :jobId AND #status IN (:from0)');
    expect(claim.ExpressionAttributeValues).toMatchObject({ ':jobId': 'job-abc', ':from0': 'pending' });
    expect(updateFields(0)).toMatchObject({ status: 'running' });

    // The report read is the requested version, not the latest.
    expect(mocks.getArtifactText).toHaveBeenCalledWith(
      'bucket',
      'artifacts/wf-1/run-0001/report.v2.md',
      expect.any(Number),
    );

    // One harness turn on the deck harness, no overrides by default.
    expect(mocks.invokeHarnessText).toHaveBeenCalledTimes(1);
    const args = mocks.invokeHarnessText.mock.calls[0]![0];
    expect(args.harnessArn).toBe(HARNESS_ARN);
    expect(args.sessionId).toBe(deckSessionId(RUN_ID, 2, 'job-abc'));
    expect(args.systemPrompt).toBeUndefined();
    expect(args.model).toBeUndefined();
    expect(args.text).toContain('# Output format');
    expect(args.text).toContain('Report version 2:');
    expect(args.text).toContain(REPORT_MARKDOWN);

    const written = puts();
    expect(written.map((put) => put.Key)).toEqual([
      'artifacts/wf-1/run-0001/deck.v2.pptx',
      'artifacts/wf-1/run-0001/deck.v2.json',
    ]);
    expect(written[0]!.ContentType).toBe(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );
    const zip = await JSZip.loadAsync(written[0]!.Body as Buffer);
    expect(Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))).toHaveLength(10);
    expect(JSON.parse(String(written[1]!.Body))).toMatchObject({ sourceReportVersion: 2 });

    const done = deckUpdates()[1]!;
    expect(done.ExpressionAttributeValues).toMatchObject({ ':from0': 'running' });
    expect(updateFields(1)).toMatchObject({
      status: 'succeeded',
      artifactKey: 'artifacts/wf-1/run-0001/deck.v2.pptx',
      jsonKey: 'artifacts/wf-1/run-0001/deck.v2.json',
      slideCount: 10,
      warnings: [],
      attempts: 1,
    });
  });

  it('repairs an invalid outline in the same session', async () => {
    mocks.invokeHarnessText
      .mockResolvedValueOnce(VALID_OUTLINE.replace('=== slide: metrics', '=== slide: chart'))
      .mockResolvedValueOnce(VALID_OUTLINE);
    await handler(JOB);

    expect(mocks.invokeHarnessText).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.invokeHarnessText.mock.calls.map(([args]) => args);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.text).toContain('# Repair');
    expect(second.text).toContain('slide 4: unknown layout "chart"');
    expect(updateFields(1)).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('records a failure with the issues when the repair is still invalid', async () => {
    mocks.invokeHarnessText.mockResolvedValue('no markers at all');
    await handler(JOB);

    expect(mocks.invokeHarnessText).toHaveBeenCalledTimes(2);
    expect(puts()).toEqual([]);
    const failed = updateFields(1);
    expect(failed.status).toBe('failed');
    expect(String(failed.error)).toContain('still invalid after a repair attempt');
    expect(String(failed.error)).toContain('no "=== slide: <layout>" marker lines found');
  });

  it('does nothing when another job owns the record', async () => {
    mocks.ddbSend.mockImplementation(async (command: Command) => {
      if (command.constructor.name === 'UpdateCommand') {
        throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
      }
      return { Item: RUN_ITEM };
    });
    await handler(JOB);
    expect(mocks.invokeHarnessText).not.toHaveBeenCalled();
    expect(puts()).toEqual([]);
  });

  it('fails with a readable reason when the report version does not exist', async () => {
    await handler({ ...JOB, version: 7 });
    expect(mocks.invokeHarnessText).not.toHaveBeenCalled();
    expect(updateFields(1)).toMatchObject({
      status: 'failed',
      error: 'report version 7 does not exist for this run',
    });
  });

  it('applies the admin prompt and model overrides', async () => {
    mocks.loadAgentConfig.mockResolvedValue({
      name: 'deck_generator',
      defaultInstructions: 'You make decks.',
      defaultModelId: 'model/default',
      defaultMaxTokens: 8192,
      instructionsOverride: 'Tuned deck prompt.',
      modelOverride: 'model/override',
    });
    mocks.invokeHarnessText.mockResolvedValueOnce(VALID_OUTLINE);
    await handler(JOB);
    const args = mocks.invokeHarnessText.mock.calls[0]![0];
    expect(args.systemPrompt).toBe('Tuned deck prompt.');
    expect(args.model).toEqual({ modelId: 'model/override', maxTokens: 8192 });
    // The output format still travels in the user message.
    expect(args.text).toContain('=== slide: <layout>');
  });

  it('records figures that are not in the report as warnings', async () => {
    mocks.invokeHarnessText.mockResolvedValueOnce(
      VALID_OUTLINE.replace('grew 12% year on year', 'grew 18% year on year'),
    );
    await handler(JOB);
    expect(updateFields(1)).toMatchObject({
      status: 'succeeded',
      warnings: ['slide 2: "18%" does not appear in the report'],
    });
  });

  it('never stores raw SDK errors', async () => {
    mocks.invokeHarnessText.mockRejectedValue(new Error('ThrottlingException: rate exceeded on arn:...'));
    await handler(JOB);
    expect(updateFields(1)).toMatchObject({
      status: 'failed',
      error: 'the deck could not be generated — please try again',
    });
  });
});

describe('helpers', () => {
  it('pads session ids to the runtime minimum', () => {
    expect(deckSessionId('r', 1, 'j').length).toBe(33);
    expect(deckSessionId(RUN_ID, 2, 'job-abc')).toMatch(/^deck-run-0001-v2-job-abc0+$/);
  });
  it('explains an output cap failure', () => {
    expect(userMessage(new Error('MaxTokensReached'))).toContain('deck_generator output limit');
  });
});

describe('deck theme loading', () => {
  const themeItem = (theme: unknown) => ({ Item: { pk: 'CONFIG', sk: 'DECK_THEME', theme } });
  const routeTheme = (item: unknown) =>
    mocks.ddbSend.mockImplementation(async (command: Command) => {
      const key = command.input.Key as { sk?: string } | undefined;
      if (command.constructor.name === 'GetCommand' && key?.sk === 'DECK_THEME') return item;
      if (command.constructor.name === 'GetCommand') return { Item: RUN_ITEM };
      return {};
    });

  it('returns a valid seeded theme', async () => {
    routeTheme(themeItem(JSON.stringify({ colors: { primary: '5B0E2D' } })));
    expect(await loadDeckTheme('table')).toEqual({ colors: { primary: '5B0E2D' } });
  });

  it('uses the default look for a missing, empty or invalid theme', async () => {
    routeTheme({});
    expect(await loadDeckTheme('table')).toBeUndefined();
    routeTheme(themeItem('{}'));
    expect(await loadDeckTheme('table')).toBeUndefined();
    routeTheme(themeItem(JSON.stringify({ colors: { primary: 'red' } })));
    expect(await loadDeckTheme('table')).toBeUndefined();
    routeTheme(themeItem('{ not json'));
    expect(await loadDeckTheme('table')).toBeUndefined();
  });

  it('renders the deck in the seeded theme', async () => {
    routeTheme(themeItem(JSON.stringify({ colors: { primary: '5B0E2D' } })));
    mocks.invokeHarnessText.mockResolvedValueOnce(VALID_OUTLINE);
    await handler(JOB);
    const zip = await JSZip.loadAsync(puts()[0]!.Body as Buffer);
    const title = await zip.file('ppt/slides/slide1.xml')!.async('string');
    expect(title).toContain('<a:srgbClr val="5B0E2D"/>');
  });
});
