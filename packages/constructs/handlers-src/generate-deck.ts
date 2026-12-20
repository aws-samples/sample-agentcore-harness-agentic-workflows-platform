/**
 * GenerateDeck — one report version → an editable .pptx (D-39).
 *
 * Invoked asynchronously by the API router (202 + poll, like plan drafts:
 * a deck call outlasts the HTTP API's ~29s integration cap). Flow:
 *   claim (pending → running) → read report vN → invoke the deck_generator
 *   harness → parse/validate the outline (one repair turn in the same
 *   session) → faithfulness warnings → render with pptxgenjs → write
 *   deck.vN.pptx + deck.vN.json → record succeeded | failed.
 *
 * Every record write is conditional on this job's `jobId`, so a superseded
 * job (a stale one replaced by a newer request) can never overwrite the
 * newer job's result. The function is configured with zero async retries;
 * users retry from the UI instead.
 *
 * Runtime AWS surface: DynamoDB on the run partition, S3 read of report
 * artifacts and write of deck artifacts, InvokeHarness on the ONE
 * deck_generator harness. No control-plane calls (D10).
 */
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  DECK_GENERATOR_AGENT_NAME,
  DeckThemeSchema,
  artifactKeys,
  parseDeckOutline,
  reportVersionsOf,
  tableKeys,
  unmatchedFigures,
  type DeckStatus,
  type DeckTheme,
} from '@agentic-platform/plan-schema';
import {
  ddb,
  getArtifactText,
  isConditionalCheckFailed,
  nowIso,
  requireEnv,
  s3,
} from './lib/common';
import { buildDeckRepairRequest, buildDeckRequest } from './lib/deck-prompt';
import { PPTX_CONTENT_TYPE, renderDeck } from './lib/deck-render';
import { invokeHarnessText } from './lib/planner-client';
import { loadAgentConfig, resolveModelInvocation } from './lib/runtime-config';

export interface DeckJobEvent {
  runId: string;
  version: number;
  jobId: string;
}

/** A failure whose message is safe and useful to show the user as-is. */
export class UserFacingError extends Error {}

/** Report characters read for the faithfulness check. */
const REPORT_READ_MAX_CHARS = 200_000;

export async function handler(event: DeckJobEvent): Promise<void> {
  const tableName = requireEnv('TABLE_NAME');
  const bucketName = requireEnv('BUCKET_NAME');
  const { runId, version, jobId } = event;

  // 1. Claim. Losing the condition means a newer request superseded this
  //    job (or it already ran): exit without touching the record.
  const claimed = await transition(tableName, event, ['pending'], {
    status: 'running',
    startedAt: nowIso(),
  });
  if (!claimed) {
    console.warn('generate-deck: job superseded before it started', { runId, version, jobId });
    return;
  }

  try {
    const run = await ddb.send(
      new GetCommand({ TableName: tableName, Key: tableKeys.run(runId) }),
    );
    if (!run.Item) {
      throw new UserFacingError(`run ${runId} no longer exists`);
    }
    const entry = reportVersionsOf(run.Item).find((item) => item.version === version);
    if (!entry || !entry.artifactKey) {
      throw new UserFacingError(`report version ${version} does not exist for this run`);
    }
    const workflowId = String(run.Item.workflowId ?? '');
    const report = await getArtifactText(bucketName, entry.artifactKey, REPORT_READ_MAX_CHARS);

    // Admin overrides (D-19): an instructions override REPLACES the harness
    // prompt, so send it only when set; the model override carries the
    // deployed maxTokens (resolveModelInvocation).
    const config = await loadAgentConfig(tableName, DECK_GENERATOR_AGENT_NAME);
    const model = resolveModelInvocation(config);
    const invocation = {
      harnessArn: requireEnv('DECK_HARNESS_ARN'),
      sessionId: deckSessionId(runId, version, jobId),
      ...(config?.instructionsOverride ? { systemPrompt: config.instructionsOverride } : {}),
      ...(model ? { model } : {}),
    };
    const asOf = new Date().toISOString().slice(0, 10);
    const meta = { asOf, reportVersion: version };

    let raw = await invokeHarnessText({
      ...invocation,
      text: buildDeckRequest({ reportMarkdown: report, reportVersion: version }),
    });
    let parsed = parseDeckOutline(raw, meta);
    let attempts = 1;
    if (!parsed.ok) {
      // One repair turn in the SAME session: the agent sees its first try.
      // The issues name slides and limits only (no report text), so they
      // are safe to log and show how often, and why, repairs are needed.
      console.warn('generate-deck: outline invalid, requesting a repair', {
        runId,
        version,
        jobId,
        issues: parsed.issues.slice(0, 10),
      });
      attempts = 2;
      raw = await invokeHarnessText({ ...invocation, text: buildDeckRepairRequest(parsed.issues) });
      parsed = parseDeckOutline(raw, meta);
    }
    if (!parsed.ok) {
      throw new UserFacingError(
        `the deck outline was still invalid after a repair attempt: ${parsed.issues.slice(0, 5).join('; ')}`,
      );
    }

    const warnings = unmatchedFigures(parsed.deck, report);
    const pptx = await renderDeck(parsed.deck, await loadDeckTheme(tableName));
    const artifactKey = artifactKeys.deckPptx(workflowId, runId, version);
    const jsonKey = artifactKeys.deckJson(workflowId, runId, version);
    await s3.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: artifactKey,
        Body: pptx,
        ContentType: PPTX_CONTENT_TYPE,
      }),
    );
    await s3.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: jsonKey,
        Body: JSON.stringify(parsed.deck),
        ContentType: 'application/json; charset=utf-8',
      }),
    );
    const recorded = await transition(tableName, event, ['running'], {
      status: 'succeeded',
      artifactKey,
      jsonKey,
      slideCount: parsed.deck.slides.length,
      warnings,
      attempts,
      finishedAt: nowIso(),
    });
    if (!recorded) {
      console.warn('generate-deck: job superseded before it finished', { runId, version, jobId });
    }
  } catch (error) {
    console.error('generate-deck failed', { runId, version, jobId, error });
    await transition(tableName, event, ['running'], {
      status: 'failed',
      error: userMessage(error),
      finishedAt: nowIso(),
    }).catch((recordError: unknown) => {
      console.error('generate-deck: could not record the failure', { runId, version, jobId, recordError });
    });
  }
}

/**
 * The workload's deck theme, seeded by every deploy from its theme file
 * (CONFIG/DECK_THEME). Branding must never fail a deck: a missing, empty or
 * invalid record renders in the platform default look.
 */
export async function loadDeckTheme(tableName: string): Promise<DeckTheme | undefined> {
  try {
    const record = await ddb.send(
      new GetCommand({ TableName: tableName, Key: tableKeys.deckTheme() }),
    );
    const raw = record.Item?.theme;
    if (typeof raw !== 'string' || raw.trim() === '' || raw.trim() === '{}') {
      return undefined;
    }
    const parsed = DeckThemeSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      console.warn('generate-deck: ignoring an invalid deck theme', {
        issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      });
      return undefined;
    }
    return parsed.data;
  } catch (error) {
    console.warn('generate-deck: could not load the deck theme; using the default', { error });
    return undefined;
  }
}

/** Runtime session ids must be at least 33 characters. */
export function deckSessionId(runId: string, version: number, jobId: string): string {
  return `deck-${runId}-v${version}-${jobId}`.slice(0, 100).padEnd(33, '0');
}

/** Map an error to a short message the UI can show. Never raw SDK errors. */
export function userMessage(error: unknown): string {
  if (error instanceof UserFacingError) {
    return error.message.slice(0, 1_000);
  }
  const text = error instanceof Error ? error.message : String(error);
  if (/maximum token limit|max_tokens|MaxTokensReached/i.test(text)) {
    return 'the deck was too long to finish in one reply — try again, or an admin can raise the deck_generator output limit';
  }
  return 'the deck could not be generated — please try again';
}

/**
 * Conditional status change on this job's deck record. Returns false when
 * the record belongs to another job or is not in an expected status.
 */
async function transition(
  tableName: string,
  job: DeckJobEvent,
  from: DeckStatus[],
  fields: Record<string, unknown>,
): Promise<boolean> {
  const names: Record<string, string> = { '#status': 'status', '#jobId': 'jobId' };
  const values: Record<string, unknown> = { ':jobId': job.jobId };
  const sets: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    // Reuse the condition's #status placeholder rather than mapping the
    // same attribute twice.
    const name = key === 'status' ? '#status' : `#f_${key}`;
    names[name] = key;
    values[`:f_${key}`] = value;
    sets.push(`${name} = :f_${key}`);
  }
  const fromTokens = from.map((status, index) => {
    values[`:from${index}`] = status;
    return `:from${index}`;
  });
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: tableKeys.deck(job.runId, job.version),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: `#jobId = :jobId AND #status IN (${fromTokens.join(', ')})`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (error) {
    if (isConditionalCheckFailed(error)) {
      return false;
    }
    throw error;
  }
}
