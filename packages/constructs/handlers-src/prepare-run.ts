/**
 * PrepareRun — first interpreter state.
 *
 * Loads the workflow + plan version from DynamoDB, validates the plan,
 * computes execution waves, and seeds the run + task records. In
 * replan-each-run mode the planner writes the run's plan, starting from the
 * workflow's latest saved plan (D-36). Idempotent:
 * runId derives from the Step Functions execution name, and the run record is
 * written with a conditional put so Lambda retries never double-seed.
 */
import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import {
  REPORT_TASK_ID,
  computeWaves,
  diffDynamicAgents,
  parsePlanDocument,
  tableKeys,
  type DynamicAgentChange,
  type PlanDocument,
  type TriggerSource,
} from '@agentic-platform/plan-schema';
import { ddb, isConditionalCheckFailed, nowIso, requireEnv } from './lib/common';
import { generatePlan, type StartingPlan } from './lib/planner-client';
import {
  loadAgentConfig,
  loadDeployedWorkerCatalog,
  loadDynamicPlanningContext,
  loadEffectiveModelCatalog,
  resolveModelInvocation,
} from './lib/runtime-config';

interface PrepareRunEvent {
  input?: {
    workflowId?: string;
    planVersion?: number;
    trigger?: string;
  };
  executionName?: string;
  /** $$.Execution.Id — stored so the API can reconcile dead runs (D-15). */
  executionArn?: string;
}

interface PrepareRunResult {
  runId: string;
  workflowId: string;
  planVersion: number;
  waves: string[][];
}

export async function handler(event: PrepareRunEvent): Promise<PrepareRunResult> {
  const tableName = requireEnv('TABLE_NAME');
  const workflowId = event.input?.workflowId;
  if (!workflowId) {
    throw new Error('StartExecution input must include workflowId');
  }
  const trigger: TriggerSource =
    event.input?.trigger === 'schedule' ? 'schedule' : 'manual';

  const meta = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.workflowMeta(workflowId) }),
  );
  if (!meta.Item) {
    throw new Error(`Workflow not found: ${workflowId}`);
  }

  const runId = event.executionName ?? randomUUID();

  let plan: PlanDocument;
  let planVersion: number;
  let replanned = false;
  // Replan provenance for the run record (D-36); unset on static runs.
  let replanRecord: {
    startingPlanVersion?: number;
    plannerAttempts?: number;
    dynamicAgentChanges?: DynamicAgentChange[];
  } = {};

  const plannerArn = process.env.PLANNER_HARNESS_ARN;
  if (meta.Item.planMode === 'replan-each-run' && plannerArn) {
    // Re-plan at execution time, starting from the latest saved plan
    // (D-36); the result becomes this run's plan-of-record, recorded on the
    // run record itself.
    const workerMap = JSON.parse(process.env.WORKER_HARNESS_MAP ?? '{}') as Record<
      string,
      string
    >;
    // Deploy-seeded catalog from the table (4KB env limit, live finding);
    // org override wins over the deployed MODEL_CATALOG; the planner's
    // admin-set instructions apply as an invocation override (D-19).
    const workerCatalog = await loadDeployedWorkerCatalog(tableName);
    const modelCatalog = await loadEffectiveModelCatalog(tableName);
    const plannerConfig = await loadAgentConfig(tableName, 'planner');
    // Undefined when the deployment has no dynamic_agent harness.
    const dynamic = await loadDynamicPlanningContext(tableName);
    planVersion = Number(meta.Item.latestVersion ?? 0);
    const startingPlan = await loadStartingPlan(tableName, workflowId, planVersion);
    const generated = await generatePlan({
      plannerHarnessArn: plannerArn,
      goal: String(meta.Item.goal ?? ''),
      workerCatalog:
        workerCatalog ?? Object.keys(workerMap).map((name) => ({ name })),
      ...(modelCatalog ? { modelCatalog } : {}),
      ...(plannerConfig?.instructionsOverride
        ? { instructionsOverride: plannerConfig.instructionsOverride }
        : {}),
      ...(() => {
        const model = resolveModelInvocation(plannerConfig);
        return model ? { model } : {};
      })(),
      sessionId: `${runId}-replanner`,
      ...(dynamic ? { dynamic, workflowId } : {}),
      ...(startingPlan ? { startingPlan } : {}),
    });
    plan = generated.plan;
    replanned = true;
    replanRecord = {
      plannerAttempts: generated.attempts,
      ...(startingPlan
        ? {
            startingPlanVersion: startingPlan.version,
            dynamicAgentChanges: diffDynamicAgents(startingPlan.plan, plan),
          }
        : {}),
    };
  } else {
    planVersion = event.input?.planVersion ?? Number(meta.Item.latestVersion);
    if (!Number.isInteger(planVersion) || planVersion < 1) {
      throw new Error(`Workflow ${workflowId} has no usable plan version`);
    }
    const versionItem = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: tableKeys.planVersion(workflowId, planVersion),
      }),
    );
    if (!versionItem.Item?.plan) {
      throw new Error(
        `Plan version ${planVersion} not found for workflow ${workflowId}`,
      );
    }
    const parsed = parsePlanDocument(versionItem.Item.plan);
    if (!parsed.ok) {
      throw new Error(
        `Stored plan v${planVersion} for workflow ${workflowId} is invalid: ${parsed.issues.join('; ')}`,
      );
    }
    plan = parsed.plan;
  }

  const waves = computeWaves(plan.tasks);
  const startedAt = nowIso();

  // Failure policy (D-20) is stamped onto the run so the policy edit that
  // happens mid-run never changes an in-flight run's behavior.
  const failurePolicy =
    meta.Item.failurePolicy === 'fail-fast' ||
    meta.Item.failurePolicy === 'retry-run'
      ? (meta.Item.failurePolicy as string)
      : 'contain';
  const maxAttempts = Math.min(
    Math.max(Math.trunc(Number(meta.Item.maxAttempts ?? 3)) || 3, 1),
    3,
  );

  try {
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          ...tableKeys.run(runId),
          entity: 'RUN',
          runId,
          workflowId,
          planVersion,
          status: 'running',
          trigger,
          goal: plan.goal,
          plan,
          replanned,
          ...replanRecord,
          failurePolicy,
          maxAttempts,
          attempts: 1,
          startedAt,
          sfnExecutionArn: event.executionArn,
          tokensInputTotal: 0,
          tokensOutputTotal: 0,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
  } catch (error) {
    if (isConditionalCheckFailed(error)) {
      // Retry of an already-seeded run: return the same shape, do not re-seed.
      return { runId, workflowId, planVersion, waves };
    }
    throw error;
  }

  await ddb.send(
    new PutCommand({
      TableName: tableName,
      Item: {
        ...tableKeys.runListItem(workflowId, startedAt, runId),
        entity: 'RUN_LIST',
        runId,
        workflowId,
        planVersion,
        status: 'running',
        trigger,
        startedAt,
        // Lets the runs list label a replanned run's plan (R-2).
        ...(replanned ? { replanned } : {}),
        ...(replanRecord.startingPlanVersion
          ? { startingPlanVersion: replanRecord.startingPlanVersion }
          : {}),
      },
    }),
  );

  const taskIds = [...plan.tasks.map((task) => task.id), REPORT_TASK_ID];
  const puts = taskIds.map((taskId) => ({
    PutRequest: {
      Item: {
        ...tableKeys.task(runId, taskId),
        entity: 'TASK',
        runId,
        workflowId,
        taskId,
        status: 'pending',
      },
    },
  }));
  for (let i = 0; i < puts.length; i += 25) {
    await ddb.send(
      new BatchWriteCommand({
        RequestItems: { [tableName]: puts.slice(i, i + 25) },
      }),
    );
  }

  return { runId, workflowId, planVersion, waves };
}

/**
 * The saved plan a replan starts from (D-36): the workflow's latest version
 * when it exists and still parses. Otherwise the replan starts from the goal
 * alone, as before D-36, so a missing or legacy-invalid version never fails
 * the run. Catalog staleness is not checked here: the planner fixes it and
 * generatePlan validates the result.
 */
async function loadStartingPlan(
  tableName: string,
  workflowId: string,
  version: number,
): Promise<StartingPlan | undefined> {
  if (!Number.isInteger(version) || version < 1) {
    return undefined;
  }
  const item = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.planVersion(workflowId, version) }),
  );
  if (!item.Item?.plan) {
    console.warn(`replan: plan v${version} of workflow ${workflowId} not found; planning from the goal`);
    return undefined;
  }
  const parsed = parsePlanDocument(item.Item.plan);
  if (!parsed.ok) {
    console.warn(
      `replan: plan v${version} of workflow ${workflowId} is invalid (${parsed.issues.join('; ')}); planning from the goal`,
    );
    return undefined;
  }
  return { version, plan: parsed.plan };
}
