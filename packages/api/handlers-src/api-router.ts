/**
 * api-router — the workflow management API.
 *
 * One thin dispatch over pure helpers. Runtime AWS surface: DynamoDB, S3 presign, StartExecution on the one interpreter,
 * Scheduler CRUD in the one schedule group with the one fixed role, and
 * async-invoke of the planner-job and deck-job Lambdas. No control-plane
 * calls.
 */
import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  DescribeExecutionCommand,
  SFNClient,
  StartExecutionCommand,
} from '@aws-sdk/client-sfn';
import {
  ConflictException,
  CreateScheduleCommand,
  DeleteScheduleCommand,
  ResourceNotFoundException,
  SchedulerClient,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { randomUUID } from 'node:crypto';
import {
  AGENT_CATALOG_PK,
  DECK_JOB_STALE_MINUTES,
  DYNAMIC_AGENT_NAME,
  LIST_INDEX_NAME,
  RESERVED_AGENT_NAMES,
  artifactKeys,
  parsePlanDocument,
  tableKeys,
  validateDynamicAgentDefinition,
  validatePlanAgainstCatalog,
  type CatalogWorker,
  type ReportVersion,
} from '@agentic-platform/plan-schema';
import {
  dynamicAgentPolicy,
  loadDeployedWorkerCatalog,
  loadDynamicPlanningContext,
  loadEffectiveModelCatalog,
} from '@agentic-platform/constructs/dist/handlers-src/lib/runtime-config';
import { invokeHarnessText } from '@agentic-platform/constructs/dist/handlers-src/lib/planner-client';
import {
  chatInvocationArgs,
  conversationOf,
  finalChatPayload,
  harnessErrorMessage,
  loadChatContext,
  loadChatMaxTurns,
  reportVersionsOf,
  turnLimitError,
} from './lib/report-chat';
import { ddb, isConditionalCheckFailed, nowIso, requireEnv } from './lib/common';
import { checkModelIds } from './lib/model-catalog-check';
import {
  badRequest,
  callerId,
  callerSubject,
  forbidden,
  isAdmin,
  json,
  notFound,
  parseBody,
  type HttpEvent,
  type HttpResponse,
} from './lib/http';
import { matchRoute } from '../src/routing';
import {
  artifactKeyBelongsToRun,
  isValidScheduleExpression,
  validateChatReport,
  validateCreateDeck,
  validateCreateWorkflow,
  validatePutAgentConfig,
  validatePutCatalogAgent,
  validatePutOrgSettings,
  validatePutReport,
  validateUpdateWorkflow,
} from '../src/validation';

const s3 = new S3Client({});
const sfn = new SFNClient({});
const scheduler = new SchedulerClient({});
const lambda = new LambdaClient({});

const PRESIGN_TTL_SECONDS = 300; // clamped 60–900

export async function handler(event: HttpEvent): Promise<HttpResponse> {
  const method = event.requestContext.http.method;
  const match = matchRoute(method, event.rawPath);
  if (!match) {
    return notFound(`no route: ${method} ${event.rawPath}`);
  }
  try {
    switch (match.key) {
      case 'listWorkflows':
        return await listWorkflows();
      case 'createWorkflow':
        return await createWorkflow(event);
      case 'getWorkflow':
        return await getWorkflow(match.params.workflowId!);
      case 'updateWorkflow':
        return await updateWorkflow(match.params.workflowId!, event);
      case 'deleteWorkflow':
        return await deleteWorkflow(match.params.workflowId!, event);
      case 'createPlanDraft':
        return await createPlanDraft(match.params.workflowId!, event);
      case 'getPlanDraft':
        return await getPlanDraft(match.params.jobId!);
      case 'savePlan':
        return await savePlan(match.params.workflowId!, event);
      case 'putSchedule':
        return await putSchedule(match.params.workflowId!, event);
      case 'runNow':
        return await runNow(match.params.workflowId!, event);
      case 'listRuns':
        return await listRuns(match.params.workflowId!);
      case 'getRun':
        return await getRun(match.params.runId!);
      case 'getArtifactUrl':
        return await getArtifactUrl(match.params.runId!, event);
      case 'chatAboutReport':
        return await chatAboutReport(match.params.runId!, event);
      case 'putReport':
        return await putReport(match.params.runId!, event);
      case 'listDecks':
        return await listDecks(match.params.runId!);
      case 'createDeck':
        return await createDeck(match.params.runId!, event);
      case 'getSettings':
        return await getSettings(event);
      case 'putAgentConfig':
        return await putAgentConfig(match.params.agentName!, event);
      case 'putOrgSettings':
        return await putOrgSettings(event);
      case 'putCatalogAgent':
        return await putCatalogAgent(match.params.name!, event);
      case 'retireCatalogAgent':
        return await retireCatalogAgent(match.params.name!, event);
    }
  } catch (error) {
    console.error('api-router error', { path: event.rawPath, error });
    return json(500, { error: 'internal error' });
  }
}

/**
 * Owner-or-admin guard (security review SEC-H1). Spend and mutation routes
 * — savePlan, runNow, createPlanDraft, putSchedule — follow the same
 * authorization rule as updateWorkflow/deleteWorkflow: the recorded creator
 * or an org admin; records without a recorded creator are admin-only.
 * Reads stay open to all signed-in users (shared-workspace model).
 */
function requireOwnerOrAdmin(
  event: HttpEvent,
  meta: Record<string, unknown>,
  action: string,
): HttpResponse | undefined {
  const owner = typeof meta.createdBy === 'string' ? meta.createdBy : undefined;
  const caller = callerId(event);
  if (!isAdmin(event) && !(owner && caller && owner === caller)) {
    return forbidden(`only the workflow owner or an org admin may ${action}`);
  }
  return undefined;
}

async function listWorkflows(): Promise<HttpResponse> {
  const result = await ddb.send(
    new QueryCommand({
      TableName: requireEnv('TABLE_NAME'),
      IndexName: LIST_INDEX_NAME,
      KeyConditionExpression: 'gsi1pk = :pk',
      ExpressionAttributeValues: { ':pk': 'WORKFLOW' },
      ScanIndexForward: false,
      Limit: 100,
    }),
  );
  return json(200, { workflows: (result.Items ?? []).map(publicWorkflow) });
}

async function createWorkflow(event: HttpEvent): Promise<HttpResponse> {
  const validated = validateCreateWorkflow(parseBody(event));
  if (!validated.ok) {
    return badRequest(validated.error);
  }
  const workflowId = randomUUID();
  const createdAt = nowIso();
  await ddb.send(
    new PutCommand({
      TableName: requireEnv('TABLE_NAME'),
      Item: {
        ...tableKeys.workflowMeta(workflowId),
        ...tableKeys.workflowListIndex(createdAt, workflowId),
        entity: 'WORKFLOW',
        workflowId,
        name: validated.value.name,
        goal: validated.value.goal,
        planMode: validated.value.planMode,
        failurePolicy: validated.value.failurePolicy,
        maxAttempts: validated.value.maxAttempts,
        latestVersion: 0,
        createdAt,
        createdBy: callerId(event),
      },
      ConditionExpression: 'attribute_not_exists(pk)',
    }),
  );
  return json(201, { workflowId });
}

async function getWorkflow(workflowId: string): Promise<HttpResponse> {
  const tableName = requireEnv('TABLE_NAME');
  const meta = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.workflowMeta(workflowId) }),
  );
  if (!meta.Item) {
    return notFound(`workflow ${workflowId}`);
  }
  let plan: unknown;
  const latestVersion = Number(meta.Item.latestVersion ?? 0);
  if (latestVersion >= 1) {
    const version = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: tableKeys.planVersion(workflowId, latestVersion),
      }),
    );
    plan = version.Item?.plan;
  }
  return json(200, { workflow: publicWorkflow(meta.Item), plan: plan ?? null });
}

/**
 * Owner edits after creation (D-19): name/goal/planMode. Authorization:
 * the recorded creator or an org admin; records without a recorded creator
 * are admin-editable only. A changed goal takes effect on the next plan
 * draft or replan-each-run execution — saved plan versions are immutable.
 */
async function updateWorkflow(
  workflowId: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  const validated = validateUpdateWorkflow(parseBody(event));
  if (!validated.ok) {
    return badRequest(validated.error);
  }
  const tableName = requireEnv('TABLE_NAME');
  const meta = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.workflowMeta(workflowId) }),
  );
  if (!meta.Item) {
    return notFound(`workflow ${workflowId}`);
  }
  const owner =
    typeof meta.Item.createdBy === 'string' ? meta.Item.createdBy : undefined;
  const caller = callerId(event);
  if (!isAdmin(event) && !(owner && caller && owner === caller)) {
    return forbidden('only the workflow owner or an org admin may edit this workflow');
  }

  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {
    ':updatedAt': nowIso(),
    ':updatedBy': caller ?? 'unknown',
  };
  const sets = ['updatedAt = :updatedAt', 'updatedBy = :updatedBy'];
  for (const [field, value] of Object.entries(validated.value)) {
    names[`#${field}`] = field;
    values[`:${field}`] = value;
    sets.push(`#${field} = :${field}`);
  }
  const updated = await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: tableKeys.workflowMeta(workflowId),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ...(Object.keys(names).length > 0
        ? { ExpressionAttributeNames: names }
        : {}),
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }),
  );
  return json(200, { workflow: publicWorkflow(updated.Attributes ?? {}) });
}

/**
 * Hard delete (owner-or-admin, same authz as updateWorkflow): removes the
 * workflow record, every saved plan version, the run-history list items,
 * each run's canonical record + task records, and the EventBridge schedule.
 * Refused (409) while a run is in flight — a live execution would keep
 * writing task records after the delete. S3 report artifacts are retained:
 * the bucket is versioned and KMS-encrypted; artifact lifecycle is a
 * data-retention concern, not a UI-delete concern.
 */
async function deleteWorkflow(
  workflowId: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  const tableName = requireEnv('TABLE_NAME');
  const meta = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.workflowMeta(workflowId) }),
  );
  if (!meta.Item) {
    return notFound(`workflow ${workflowId}`);
  }
  const owner =
    typeof meta.Item.createdBy === 'string' ? meta.Item.createdBy : undefined;
  const caller = callerId(event);
  if (!isAdmin(event) && !(owner && caller && owner === caller)) {
    return forbidden(
      'only the workflow owner or an org admin may delete this workflow',
    );
  }

  // Collect the full WF# partition: META, VER#*, RUN#* list items.
  const workflowItems = await queryAllKeys(tableName, `WF#${workflowId}`);
  const runIds: string[] = [];
  for (const key of workflowItems) {
    // Run list items are RUN#<startedAtIso>#<runId>.
    if (key.sk.startsWith('RUN#')) {
      const runId = key.sk.split('#')[2];
      if (runId) {
        runIds.push(runId);
      }
    }
  }

  // In-flight guard: check canonical run records (list items can lag).
  for (const runId of runIds) {
    const run = await ddb.send(
      new GetCommand({ TableName: tableName, Key: tableKeys.run(runId) }),
    );
    if (run.Item?.status === 'running') {
      return json(409, {
        error: `run ${runId} is still in progress — wait for it to finish (or fail) before deleting this workflow`,
      });
    }
  }

  // Schedule first: stop future triggers before removing state.
  let scheduleDeleted = false;
  try {
    await scheduler.send(
      new DeleteScheduleCommand({
        Name: `wf-${workflowId}`,
        GroupName: requireEnv('SCHEDULE_GROUP_NAME'),
      }),
    );
    scheduleDeleted = true;
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) {
      throw error;
    }
    // ResourceNotFound: the workflow never had a schedule — fine.
  }

  // Each run's canonical partition: META + TASK#*.
  const keys = [...workflowItems];
  for (const runId of runIds) {
    keys.push(...(await queryAllKeys(tableName, `RUN#${runId}`)));
  }
  await batchDelete(tableName, keys);

  return json(200, {
    workflowId,
    deleted: { items: keys.length, runs: runIds.length },
    scheduleDeleted,
  });
}

/** All primary keys in a partition (paginated, keys only). */
async function queryAllKeys(
  tableName: string,
  pk: string,
): Promise<Array<{ pk: string; sk: string }>> {
  const keys: Array<{ pk: string; sk: string }> = [];
  let cursor: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': pk },
        ProjectionExpression: 'pk, sk',
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    for (const item of page.Items ?? []) {
      keys.push({ pk: String(item.pk), sk: String(item.sk) });
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return keys;
}

/** Batch-delete keys in chunks of 25, retrying unprocessed items. */
async function batchDelete(
  tableName: string,
  keys: Array<{ pk: string; sk: string }>,
): Promise<void> {
  for (let i = 0; i < keys.length; i += 25) {
    let requests = keys
      .slice(i, i + 25)
      .map((key) => ({ DeleteRequest: { Key: key } }));
    for (let attempt = 0; requests.length > 0 && attempt < 5; attempt++) {
      const result = await ddb.send(
        new BatchWriteCommand({ RequestItems: { [tableName]: requests } }),
      );
      requests = (result.UnprocessedItems?.[tableName] ?? []) as typeof requests;
      if (requests.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
    if (requests.length > 0) {
      throw new Error(`batch delete left ${requests.length} unprocessed item(s)`);
    }
  }
}

/**
 * Runtime configuration read (D-19): agent prompts (defaults + overrides),
 * org settings, and the deployed model catalog fallback. Readable by every
 * signed-in user — the UI needs it to render; mutation is admin-gated.
 */
async function getSettings(event: HttpEvent): Promise<HttpResponse> {
  const result = await ddb.send(
    new QueryCommand({
      TableName: requireEnv('TABLE_NAME'),
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': 'CONFIG' },
    }),
  );
  const agents: Array<Record<string, unknown>> = [];
  let org: Record<string, unknown> = {};
  for (const item of result.Items ?? []) {
    const { pk: _pk, sk, entity: _entity, ...rest } = item;
    if (typeof sk === 'string' && sk.startsWith('AGENT#')) {
      agents.push(rest);
    } else if (sk === 'ORG') {
      org = rest;
    }
  }
  agents.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const deployedJson = process.env.MODEL_CATALOG;
  // Dynamic agents (D-34): the tool set the planner may choose from is the
  // dynamic_agent harness's deployed tools; the catalog lists every row
  // (retired too) so admins can restore.
  const dynamicAgentsEnabled = Boolean(process.env.DYNAMIC_AGENT_HARNESS_ARN);
  const dynamicTools = agents.find((agent) => agent.name === DYNAMIC_AGENT_NAME)
    ?.defaultTools;
  return json(200, {
    agents,
    org,
    deployedModelCatalog: deployedJson ? JSON.parse(deployedJson) : [],
    isAdmin: isAdmin(event),
    dynamicAgentsEnabled,
    dynamicAgentTools:
      dynamicAgentsEnabled && Array.isArray(dynamicTools) ? dynamicTools : [],
    dynamicAgentCatalog: dynamicAgentsEnabled
      ? await listCatalogAgents(requireEnv('TABLE_NAME'))
      : [],
  });
}

/** Every AGENT_CATALOG row (all statuses), keys stripped, sorted by name. */
async function listCatalogAgents(
  tableName: string,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  let cursor: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': AGENT_CATALOG_PK },
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    for (const item of page.Items ?? []) {
      rows.push(publicCatalogAgent(item));
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  rows.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return rows;
}

function publicCatalogAgent(item: Record<string, unknown>): Record<string, unknown> {
  const { pk: _pk, sk: _sk, entity: _entity, ...row } = item;
  return row;
}

/**
 * Admin: promote a dynamic agent into the reusable catalog, or edit/restore
 * a catalog row (D-34). Promotion verifies provenance server-side: the
 * source plan version (or run of the same workflow) must exist and define
 * the named agent. Edits are optimistic on `version`. Catalog rows are data
 * only — nothing is deployed; every catalog agent runs on the shared
 * dynamic_agent harness.
 */
async function putCatalogAgent(
  name: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  if (!isAdmin(event)) {
    return forbidden('admin group membership required to manage the dynamic agent catalog');
  }
  if (!process.env.DYNAMIC_AGENT_HARNESS_ARN) {
    return json(503, { error: 'dynamic agents are not enabled in this deployment' });
  }
  const validated = validatePutCatalogAgent(name, parseBody(event));
  if (!validated.ok) {
    return badRequest(validated.error);
  }
  const input = validated.value;
  const tableName = requireEnv('TABLE_NAME');
  const catalog: CatalogWorker[] =
    (await loadDeployedWorkerCatalog(tableName)) ??
    Object.keys(
      JSON.parse(requireEnv('WORKER_HARNESS_MAP')) as Record<string, string>,
    ).map((workerName) => ({ name: workerName }));
  const systemNames = catalog.map((worker) => worker.name);
  const modelCatalog = await loadEffectiveModelCatalog(tableName);
  const dynamic = await loadDynamicPlanningContext(tableName);
  const def = {
    ...(input.description !== undefined ? { description: input.description } : {}),
    prompt: input.prompt,
    ...(input.basedOn !== undefined ? { basedOn: input.basedOn } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.tools !== undefined ? { tools: input.tools } : {}),
  };
  const issues: string[] = [];
  if (systemNames.includes(name)) {
    issues.push(`name: "${name}" clashes with a system worker — pick another name`);
  } else if ((RESERVED_AGENT_NAMES as readonly string[]).includes(name)) {
    issues.push(`name: "${name}" clashes with a reserved agent name — pick another name`);
  }
  issues.push(
    ...validateDynamicAgentDefinition(def, {
      label: name,
      systemNames,
      tools: dynamic?.tools ?? [],
      ...(modelCatalog ? { modelCatalog } : {}),
    }),
  );
  if (issues.length > 0) {
    return json(400, { error: 'catalog agent failed validation', issues });
  }
  // D-20: an invalid model id only surfaces at run time, so verify now.
  if (def.model !== undefined) {
    const check = await checkModelIds([def.model]);
    if (check.invalid.length > 0) {
      return json(400, {
        error:
          'model id not found in Bedrock in this region (checked foundation models and inference profiles)',
        issues: check.invalid,
      });
    }
  }
  const key = tableKeys.catalogAgent(name);
  const now = nowIso();
  const caller = callerId(event);

  if (input.baseVersion === undefined) {
    const source = input.source!;
    let plan: unknown;
    if (source.planVersion !== undefined) {
      const version = await ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: tableKeys.planVersion(source.workflowId, source.planVersion),
        }),
      );
      if (!version.Item) {
        return notFound(`plan v${source.planVersion} of workflow ${source.workflowId}`);
      }
      plan = version.Item.plan;
    } else {
      const run = await ddb.send(
        new GetCommand({ TableName: tableName, Key: tableKeys.run(source.runId!) }),
      );
      if (!run.Item) {
        return notFound(`run ${source.runId}`);
      }
      if (run.Item.workflowId !== source.workflowId) {
        return badRequest(
          `run ${source.runId} does not belong to workflow ${source.workflowId}`,
        );
      }
      plan = run.Item.plan;
    }
    const sourceAgents = (plan as { dynamicAgents?: Array<{ name?: unknown }> } | undefined)
      ?.dynamicAgents;
    if (!Array.isArray(sourceAgents) || !sourceAgents.some((agent) => agent?.name === source.agentName)) {
      return badRequest(
        `the source plan does not define a dynamic agent named "${source.agentName}"`,
      );
    }
    const item = {
      ...key,
      entity: 'CATALOG_AGENT',
      name,
      ...def,
      status: 'active',
      version: 1,
      source,
      ...(caller ? { promotedBy: caller } : {}),
      promotedAt: now,
    };
    try {
      await ddb.send(
        new PutCommand({
          TableName: tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return json(409, { error: `catalog agent "${name}" already exists — edit it instead` });
      }
      throw error;
    }
    return json(201, publicCatalogAgent(item));
  }

  // Edit / restore: replace the whole definition, optimistic on version.
  const names: Record<string, string> = { '#version': 'version' };
  const values: Record<string, unknown> = {
    ':base': input.baseVersion,
    ':next': input.baseVersion + 1,
    ':now': now,
    ':by': caller ?? 'unknown',
  };
  const sets = ['#version = :next', 'updatedAt = :now', 'updatedBy = :by'];
  const removes: string[] = [];
  const fields: Array<keyof typeof def> = ['description', 'prompt', 'basedOn', 'model', 'tools'];
  for (const field of fields) {
    names[`#${field}`] = field;
    if (def[field] === undefined) {
      removes.push(`#${field}`);
    } else {
      sets.push(`#${field} = :${field}`);
      values[`:${field}`] = def[field];
    }
  }
  if (input.restore) {
    names['#status'] = 'status';
    sets.push('#status = :active');
    values[':active'] = 'active';
  }
  let updated: Record<string, unknown> | undefined;
  try {
    const result = await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: key,
        UpdateExpression: `SET ${sets.join(', ')}${
          removes.length > 0 ? ` REMOVE ${removes.join(', ')}` : ''
        }`,
        ConditionExpression: 'attribute_exists(pk) AND #version = :base',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    updated = result.Attributes;
  } catch (error) {
    if (isConditionalCheckFailed(error)) {
      return json(409, {
        error: 'catalog agent changed since you loaded it (or does not exist) — reload and retry',
      });
    }
    throw error;
  }
  return json(200, publicCatalogAgent(updated ?? {}));
}

/** Admin: retire a catalog agent (kept for audit and restore). */
async function retireCatalogAgent(
  name: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  if (!isAdmin(event)) {
    return forbidden('admin group membership required to manage the dynamic agent catalog');
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: requireEnv('TABLE_NAME'),
        Key: tableKeys.catalogAgent(name),
        UpdateExpression:
          'SET #status = :retired, #version = #version + :one, updatedAt = :now, updatedBy = :by',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: {
          ':retired': 'retired',
          ':one': 1,
          ':now': nowIso(),
          ':by': callerId(event) ?? 'unknown',
        },
      }),
    );
  } catch (error) {
    if (isConditionalCheckFailed(error)) {
      return notFound(`catalog agent ${name}`);
    }
    throw error;
  }
  return json(200, { name, status: 'retired' });
}

/** Admin: set/clear an agent's prompt override (applied next invocation). */
async function putAgentConfig(
  agentName: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  if (!isAdmin(event)) {
    return forbidden('admin group membership required to edit agent prompts');
  }
  const validated = validatePutAgentConfig(parseBody(event));
  if (!validated.ok) {
    return badRequest(validated.error);
  }
  const tableName = requireEnv('TABLE_NAME');
  const key = tableKeys.agentConfig(agentName);
  const existing = await ddb.send(
    new GetCommand({ TableName: tableName, Key: key }),
  );
  if (!existing.Item) {
    return notFound(`agent config ${agentName}`);
  }
  const patch = validated.value;
  // D-20 applies to agent model overrides too: an invalid id only surfaces
  // at run time as a harness RuntimeClientError, so verify at save time.
  if (typeof patch.modelOverride === 'string') {
    const check = await checkModelIds([patch.modelOverride]);
    if (check.invalid.length > 0) {
      return json(400, {
        error:
          'model id not found in Bedrock in this region (checked foundation models and inference profiles)',
        issues: check.invalid,
      });
    }
  }
  // Tri-state patch → one UpdateItem: set fields with values, REMOVE the
  // explicitly cleared ones, leave absent fields untouched.
  const sets: string[] = ['updatedAt = :now', 'updatedBy = :by'];
  const removes: string[] = [];
  const values: Record<string, unknown> = {
    ':now': nowIso(),
    ':by': callerId(event) ?? 'unknown',
  };
  const apply = (field: keyof typeof patch, placeholder: string) => {
    const raw = patch[field];
    if (raw === undefined) {
      return;
    }
    if (raw === null) {
      removes.push(field);
    } else {
      sets.push(`${field} = ${placeholder}`);
      values[placeholder] = raw;
    }
  };
  apply('instructionsOverride', ':instructions');
  apply('modelOverride', ':model');
  apply('thinkingEffortOverride', ':thinking');
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: key,
      UpdateExpression: `SET ${sets.join(', ')}${
        removes.length > 0 ? ` REMOVE ${removes.join(', ')}` : ''
      }`,
      ExpressionAttributeValues: values,
    }),
  );
  return json(200, { name: agentName, ...patch });
}

/**
 * Admin: set/clear org-wide settings. Tri-state per field (model catalog
 * override, report-chat turn limit): absent = untouched, null = restore
 * default, value = set. One UpdateItem applies the whole patch.
 */
async function putOrgSettings(event: HttpEvent): Promise<HttpResponse> {
  if (!isAdmin(event)) {
    return forbidden('admin group membership required to edit org settings');
  }
  const validated = validatePutOrgSettings(parseBody(event));
  if (!validated.ok) {
    return badRequest(validated.error);
  }
  const patch = validated.value;
  const sets = ['entity = :entity', 'updatedAt = :now', 'updatedBy = :by'];
  const removes: string[] = [];
  const values: Record<string, unknown> = {
    ':entity': 'ORG_SETTINGS',
    ':now': nowIso(),
    ':by': callerId(event) ?? 'unknown',
  };

  // D-20: an invalid id only surfaces at run time as a harness
  // RuntimeClientError, so verify against Bedrock in-region at save time.
  let verified: boolean | undefined;
  if (patch.modelCatalog === null) {
    removes.push('modelCatalog');
  } else if (patch.modelCatalog) {
    const check = await checkModelIds(patch.modelCatalog.map((entry) => entry.modelId));
    if (check.invalid.length > 0) {
      return json(400, {
        error:
          'model id(s) not found in Bedrock in this region (checked foundation models and inference profiles)',
        issues: check.invalid,
      });
    }
    verified = check.verified;
    sets.push('modelCatalog = :catalog');
    values[':catalog'] = patch.modelCatalog;
  }

  if (patch.chatMaxTurns === null) {
    removes.push('chatMaxTurns');
  } else if (patch.chatMaxTurns !== undefined) {
    sets.push('chatMaxTurns = :chatMaxTurns');
    values[':chatMaxTurns'] = patch.chatMaxTurns;
  }

  await ddb.send(
    new UpdateCommand({
      TableName: requireEnv('TABLE_NAME'),
      Key: tableKeys.orgSettings(),
      UpdateExpression: `SET ${sets.join(', ')}${
        removes.length > 0 ? ` REMOVE ${removes.join(', ')}` : ''
      }`,
      ExpressionAttributeValues: values,
    }),
  );
  return json(200, {
    ...(patch.modelCatalog !== undefined ? { modelCatalog: patch.modelCatalog } : {}),
    ...(patch.chatMaxTurns !== undefined ? { chatMaxTurns: patch.chatMaxTurns } : {}),
    // False when Bedrock listing was unavailable and the save proceeded
    // unverified — the UI can surface a caution.
    ...(verified !== undefined ? { verified } : {}),
  });
}

async function createPlanDraft(
  workflowId: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  const tableName = requireEnv('TABLE_NAME');
  const meta = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.workflowMeta(workflowId) }),
  );
  if (!meta.Item) {
    return notFound(`workflow ${workflowId}`);
  }
  // Plan drafting invokes the deep-model planner — spend, so owner-gated.
  const denied = requireOwnerOrAdmin(event, meta.Item, 'draft plans for this workflow');
  if (denied) {
    return denied;
  }
  const jobId = randomUUID();
  await ddb.send(
    new PutCommand({
      TableName: tableName,
      Item: {
        ...tableKeys.plannerJob(jobId),
        entity: 'PLANNER_JOB',
        jobId,
        workflowId,
        status: 'pending',
        createdAt: nowIso(),
      },
    }),
  );
  await lambda.send(
    new InvokeCommand({
      FunctionName: requireEnv('PLANNER_JOB_FUNCTION_NAME'),
      InvocationType: 'Event',
      Payload: JSON.stringify({
        jobId,
        workflowId,
        goal: String(meta.Item.goal ?? ''),
      }),
    }),
  );
  // Async 202 + poll — planner latency exceeds synchronous budgets.
  return json(202, { jobId });
}

async function getPlanDraft(jobId: string): Promise<HttpResponse> {
  const job = await ddb.send(
    new GetCommand({
      TableName: requireEnv('TABLE_NAME'),
      Key: tableKeys.plannerJob(jobId),
    }),
  );
  if (!job.Item) {
    return notFound(`plan draft job ${jobId}`);
  }
  const { pk: _pk, sk: _sk, entity: _entity, ...publicJob } = job.Item;
  return json(200, publicJob);
}

async function savePlan(
  workflowId: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  const body = parseBody(event) as { plan?: unknown } | null;
  if (!body || body.plan === undefined) {
    return badRequest('body must be { plan: <plan document> }');
  }
  const parsed = parsePlanDocument(body.plan);
  if (!parsed.ok) {
    return json(422, { error: 'plan failed validation', issues: parsed.issues });
  }
  // Full semantic validation: workers, tool names, AND model ids must be
  // real (D-14, D-18). Catalog is deploy-seeded in the table (4KB env
  // limit, live finding); WORKER_HARNESS_MAP is the names-only fallback.
  const catalog =
    (await loadDeployedWorkerCatalog(requireEnv('TABLE_NAME'))) ??
    Object.keys(
      JSON.parse(requireEnv('WORKER_HARNESS_MAP')) as Record<string, string>,
    ).map((name) => ({ name }));
  // Effective catalog: org admin override wins over the deployed default.
  const modelCatalog = await loadEffectiveModelCatalog(requireEnv('TABLE_NAME'));
  // Dynamic agents (D-34): undefined policy when the feature is off.
  const dynamicPolicy = dynamicAgentPolicy(
    await loadDynamicPlanningContext(requireEnv('TABLE_NAME')),
    { checkClashes: true, workflowId },
  );
  const semanticIssues = validatePlanAgainstCatalog(
    parsed.plan,
    catalog,
    modelCatalog,
    dynamicPolicy,
  );
  if (semanticIssues.length > 0) {
    return json(422, {
      error: 'plan references unknown workers, tools, or models',
      issues: semanticIssues,
    });
  }

  const tableName = requireEnv('TABLE_NAME');
  const meta = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.workflowMeta(workflowId) }),
  );
  if (!meta.Item) {
    return notFound(`workflow ${workflowId}`);
  }
  // Replacing the plan changes what future runs execute — owner-gated.
  const denied = requireOwnerOrAdmin(event, meta.Item, 'save plans for this workflow');
  if (denied) {
    return denied;
  }
  const version = Number(meta.Item.latestVersion ?? 0) + 1;
  await ddb.send(
    new PutCommand({
      TableName: tableName,
      Item: {
        ...tableKeys.planVersion(workflowId, version),
        entity: 'PLAN_VERSION',
        workflowId,
        version,
        plan: parsed.plan,
        savedAt: nowIso(),
        savedBy: callerId(event),
      },
      ConditionExpression: 'attribute_not_exists(pk) OR attribute_not_exists(sk)',
    }),
  );
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: tableKeys.workflowMeta(workflowId),
      UpdateExpression: 'SET latestVersion = :version',
      ExpressionAttributeValues: { ':version': version },
    }),
  );
  return json(200, { version });
}

async function putSchedule(
  workflowId: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  const body = parseBody(event) as {
    expression?: string;
    enabled?: boolean;
  } | null;
  const expression = body?.expression?.trim() ?? '';
  const enabled = body?.enabled !== false;
  if (!isValidScheduleExpression(expression)) {
    return badRequest(
      'expression must be rate(<n> <unit>) or cron(<fields>) — e.g. rate(7 days)',
    );
  }
  const tableName = requireEnv('TABLE_NAME');
  const meta = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.workflowMeta(workflowId) }),
  );
  if (!meta.Item) {
    return notFound(`workflow ${workflowId}`);
  }
  // Schedules trigger recurring model spend — owner-gated (SEC-H1).
  const denied = requireOwnerOrAdmin(event, meta.Item, 'schedule this workflow');
  if (denied) {
    return denied;
  }
  if (Number(meta.Item.latestVersion ?? 0) < 1) {
    return badRequest('save a plan before scheduling the workflow');
  }

  const scheduleInput = {
    Name: `wf-${workflowId}`,
    GroupName: requireEnv('SCHEDULE_GROUP_NAME'),
    ScheduleExpression: expression,
    FlexibleTimeWindow: { Mode: 'OFF' as const },
    State: (enabled ? 'ENABLED' : 'DISABLED') as 'ENABLED' | 'DISABLED',
    Target: {
      Arn: requireEnv('STATE_MACHINE_ARN'),
      RoleArn: requireEnv('SCHEDULER_ROLE_ARN'),
      Input: JSON.stringify({ workflowId, trigger: 'schedule' }),
      DeadLetterConfig: { Arn: requireEnv('SCHEDULER_DLQ_ARN') },
      RetryPolicy: { MaximumRetryAttempts: 2 },
    },
  };
  try {
    await scheduler.send(new CreateScheduleCommand(scheduleInput));
  } catch (error) {
    if (error instanceof ConflictException) {
      await scheduler.send(new UpdateScheduleCommand(scheduleInput));
    } else {
      throw error;
    }
  }
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: tableKeys.workflowMeta(workflowId),
      UpdateExpression: 'SET schedule = :schedule',
      ExpressionAttributeValues: { ':schedule': { expression, enabled } },
    }),
  );
  return json(200, { workflowId, schedule: { expression, enabled } });
}

async function runNow(
  workflowId: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  const tableName = requireEnv('TABLE_NAME');
  const meta = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: tableKeys.workflowMeta(workflowId),
    }),
  );
  if (!meta.Item) {
    return notFound(`workflow ${workflowId}`);
  }
  // Running a workflow triggers model spend — owner-gated (SEC-H1).
  const denied = requireOwnerOrAdmin(event, meta.Item, 'run this workflow');
  if (denied) {
    return denied;
  }
  const version = Number(meta.Item.latestVersion ?? 0);
  if (version < 1) {
    return badRequest('save a plan before running the workflow');
  }
  // Stale-plan guard: a saved plan can outlive the catalogs it was validated
  // against (live incident: a pre-validation plan carrying modelOverride
  // "o3" failed every run at ConverseStream depth). Re-validate at the run
  // action so the user gets an actionable 422 instead of a deep run failure.
  // Static plans only — replan-each-run starts from the saved plan but the
  // planner fixes stale references and the result is validated (D-36).
  if (meta.Item.planMode !== 'replan-each-run') {
    const versionItem = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: tableKeys.planVersion(workflowId, version),
      }),
    );
    const parsed = parsePlanDocument(versionItem.Item?.plan);
    if (parsed.ok) {
      const catalog =
        (await loadDeployedWorkerCatalog(tableName)) ??
        Object.keys(
          JSON.parse(requireEnv('WORKER_HARNESS_MAP')) as Record<string, string>,
        ).map((name) => ({ name }));
      const modelCatalog = await loadEffectiveModelCatalog(tableName);
      // A catalog agent promoted after the plan was saved must not make the
      // saved plan stale, so name clashes are not re-checked here.
      const dynamicPolicy = dynamicAgentPolicy(
        await loadDynamicPlanningContext(tableName),
        { checkClashes: false, workflowId },
      );
      const staleIssues = validatePlanAgainstCatalog(
        parsed.plan,
        catalog,
        modelCatalog,
        dynamicPolicy,
      );
      if (staleIssues.length > 0) {
        return json(422, {
          error: `plan v${version} is no longer valid against the current worker/model catalogs — use "Edit plan" to fix it (or update the catalogs) and save a new version`,
          issues: staleIssues,
        });
      }
    }
  }
  const execution = await sfn.send(
    new StartExecutionCommand({
      stateMachineArn: requireEnv('STATE_MACHINE_ARN'),
      input: JSON.stringify({ workflowId, trigger: 'manual' }),
    }),
  );
  return json(202, { executionArn: execution.executionArn });
}

async function listRuns(workflowId: string): Promise<HttpResponse> {
  const result = await ddb.send(
    new QueryCommand({
      TableName: requireEnv('TABLE_NAME'),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)',
      ExpressionAttributeValues: {
        ':pk': `WF#${workflowId}`,
        ':sk': 'RUN#',
      },
      ScanIndexForward: false,
      Limit: 50,
    }),
  );
  const runs = (result.Items ?? []).map((item) => {
    const { pk: _pk, sk: _sk, entity: _entity, ...run } = item;
    return run;
  });
  return json(200, { runs });
}

async function getRun(runId: string): Promise<HttpResponse> {
  const tableName = requireEnv('TABLE_NAME');
  let run = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.run(runId) }),
  );
  if (!run.Item) {
    return notFound(`run ${runId}`);
  }
  // Reconcile zombie runs (D-15): a States.Runtime failure bypasses every
  // Catch, so finalize never sweeps. If the execution ended while the record
  // says running, mark the run and its in-flight tasks accordingly.
  if (run.Item.status === 'running' && run.Item.sfnExecutionArn) {
    const reconciled = await reconcileDeadRun(
      tableName,
      runId,
      String(run.Item.workflowId ?? ''),
      String(run.Item.sfnExecutionArn),
      run.Item.startedAt ? String(run.Item.startedAt) : undefined,
    );
    if (reconciled) {
      run = await ddb.send(
        new GetCommand({ TableName: tableName, Key: tableKeys.run(runId) }),
      );
      if (!run.Item) {
        return notFound(`run ${runId}`);
      }
    }
  }
  const tasks = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)',
      ExpressionAttributeValues: { ':pk': `RUN#${runId}`, ':sk': 'TASK#' },
    }),
  );
  const {
    pk: _pk,
    sk: _sk,
    entity: _entity,
    plan, // large; clients fetch the plan via the workflow endpoint
    ...publicRun
  } = run.Item;
  // The run's own plan can differ from the workflow's saved plan
  // (replan-each-run), so surface the parts the run view needs: the dynamic
  // agents it defined and which worker ran each task (D-34).
  const runPlan = plan as
    | { dynamicAgents?: unknown[]; tasks?: Array<{ id: string; worker: string }> }
    | undefined;
  const dynamicAgents = runPlan?.dynamicAgents ?? [];
  const taskWorkers = Object.fromEntries(
    (runPlan?.tasks ?? []).map((task) => [task.id, task.worker]),
  );
  return json(200, {
    run: { ...publicRun, dynamicAgents, taskWorkers },
    tasks: (tasks.Items ?? []).map((item) => {
      const { pk: _tpk, sk: _tsk, entity: _tentity, ...task } = item;
      return task;
    }),
  });
}

async function getArtifactUrl(
  runId: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  const key = event.queryStringParameters?.key;
  if (!key) {
    return badRequest('query parameter "key" is required');
  }
  const run = await ddb.send(
    new GetCommand({
      TableName: requireEnv('TABLE_NAME'),
      Key: tableKeys.run(runId),
    }),
  );
  if (!run.Item) {
    return notFound(`run ${runId}`);
  }
  const workflowId = String(run.Item.workflowId ?? '');
  if (!artifactKeyBelongsToRun(key, workflowId, runId)) {
    return json(403, { error: 'artifact key does not belong to this run' });
  }
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: requireEnv('BUCKET_NAME'), Key: key }),
    { expiresIn: PRESIGN_TTL_SECONDS },
  );
  return json(200, { url, expiresInSeconds: PRESIGN_TTL_SECONDS });
}

/**
 * Chat over a run's report (POST /runs/{runId}/chat). The dedicated
 * `report_chat` harness answers using ONLY the report and the specialist task
 * outputs it was built from, both injected into the request; it may also
 * return one section-scoped edit proposal (see lib/report-chat.ts).
 *
 * Synchronous (single bounded invocation fits the 29s router budget). The
 * client sends the whole transcript plus its conversation id, and every turn
 * of a thread reuses one runtime session: grounding travels on turn 0 only,
 * which keeps a warm container and avoids re-sending the report (D-33).
 * Admin prompt / model overrides from Settings apply as they do for workers
 * (D-19), so the chat prompt is tunable without a deploy. Reads are open to
 * every signed-in user (shared-workspace model, matching getRun); saving an
 * edit is a separate owner-or-admin route (putReport).
 */
async function chatAboutReport(
  runId: string,
  event: HttpEvent,
): Promise<HttpResponse> {
  const validated = validateChatReport(parseBody(event));
  if (!validated.ok) {
    return badRequest(validated.error);
  }
  const harnessArn = process.env.REPORT_CHAT_HARNESS_ARN;
  if (!harnessArn) {
    return json(503, {
      error:
        'report chat is not enabled for this deployment — add an agent named "report_chat" to the workload',
    });
  }
  const tableName = requireEnv('TABLE_NAME');
  const maxTurns = await loadChatMaxTurns(tableName);
  if (validated.value.messages.length > maxTurns) {
    return badRequest(turnLimitError(maxTurns));
  }
  const loaded = await loadChatContext({
    tableName,
    bucketName: requireEnv('BUCKET_NAME'),
    runId,
  });
  if (!loaded.ok) {
    return json(loaded.status, { error: loaded.error });
  }
  try {
    const raw = await invokeHarnessText(
      chatInvocationArgs(
        harnessArn,
        loaded.context,
        validated.value.messages,
        conversationOf(validated.value, callerSubject(event)),
      ),
    );
    return json(200, finalChatPayload(raw, loaded.context));
  } catch (error) {
    console.error('chatAboutReport: harness invocation failed', { runId, error });
    return json(502, { error: harnessErrorMessage(error) });
  }
}

/**
 * Save an edited report as a new version (PUT /runs/{runId}/report).
 * Owner-or-admin of the run's workflow (mutation, like savePlan). The
 * original report.md is never overwritten: v2, v3, … are separate objects
 * under the run's artifact prefix, the run's reportVersions list grows, and
 * reportArtifactKey moves to the newest. `baseVersion` gives optimistic
 * concurrency: a stale editor gets a 409 instead of clobbering a newer save.
 */
async function putReport(runId: string, event: HttpEvent): Promise<HttpResponse> {
  const validated = validatePutReport(parseBody(event));
  if (!validated.ok) {
    return badRequest(validated.error);
  }
  const tableName = requireEnv('TABLE_NAME');
  const run = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.run(runId) }),
  );
  if (!run.Item) {
    return notFound(`run ${runId}`);
  }
  const workflowId = String(run.Item.workflowId ?? '');
  const meta = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.workflowMeta(workflowId) }),
  );
  if (!meta.Item) {
    return notFound(`workflow ${workflowId}`);
  }
  const denied = requireOwnerOrAdmin(event, meta.Item, 'edit this report');
  if (denied) {
    return denied;
  }
  if (typeof run.Item.reportArtifactKey !== 'string') {
    return json(409, { error: 'this run has no report to edit yet' });
  }
  const versions = reportVersionsOf(run.Item);
  const latest = versions[versions.length - 1]!;
  if (validated.value.baseVersion !== latest.version) {
    return json(409, {
      error: `report has changed since you started editing (you edited v${validated.value.baseVersion}, latest is v${latest.version}) — reload and reapply your changes`,
      latestVersion: latest.version,
    });
  }
  const version = latest.version + 1;
  const artifactKey = artifactKeys.reportVersion(workflowId, runId, version);
  const bucket = requireEnv('BUCKET_NAME');
  // The version key is deterministic, so two editors saving from the same
  // base both target report.v<n>.md. The DynamoDB write below is conditional,
  // but a plain PutObject is not: the loser's bytes could overwrite the
  // winner's object before the winner's record update lands. IfNoneMatch: '*'
  // makes the object write conditional too (S3 returns 412 for the second
  // writer), so the same 409 the record guard produces applies here.
  const stored = await s3
    .send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: artifactKey,
        Body: validated.value.markdown,
        ContentType: 'text/markdown; charset=utf-8',
        IfNoneMatch: '*',
      }),
    )
    .then(() => true)
    .catch((error: unknown) => {
      const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (failure.name === 'PreconditionFailed' || failure.$metadata?.httpStatusCode === 412) {
        return false;
      }
      throw error;
    });
  if (!stored) {
    return json(409, {
      error: 'report changed concurrently — reload and reapply your changes',
    });
  }
  const entry: ReportVersion = {
    version,
    artifactKey,
    savedAt: nowIso(),
    savedBy: callerId(event) ?? 'unknown',
    ...(validated.value.note ? { note: validated.value.note } : {}),
  };
  const updated = await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: tableKeys.run(runId),
      UpdateExpression:
        'SET reportArtifactKey = :key, reportVersions = :versions',
      // Guard the write too: only advance from the version we read.
      ConditionExpression: 'reportArtifactKey = :expectedKey',
      ExpressionAttributeValues: {
        ':key': artifactKey,
        ':versions': [...versions, entry],
        ':expectedKey': latest.artifactKey,
      },
      ReturnValues: 'ALL_NEW',
    }),
  ).catch((error: unknown) => {
    if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
      return undefined;
    }
    throw error;
  });
  if (!updated) {
    // The record moved on under us; the object we just wrote belongs to no
    // version, so remove it rather than leave an orphan. Best effort: a
    // failed cleanup must not mask the 409 the caller needs.
    await s3
      .send(new DeleteObjectCommand({ Bucket: bucket, Key: artifactKey }))
      .catch((error: unknown) => {
        console.warn('putReport: orphan cleanup failed', { runId, artifactKey, error });
      });
    return json(409, {
      error: 'report changed concurrently — reload and reapply your changes',
    });
  }
  return json(200, {
    version: entry,
    reportArtifactKey: artifactKey,
    reportVersions: [...versions, entry],
  });
}

// ── Slide decks (D-39) ──────────────────────────────────────────────────────

function deckFeatureEnabled(): boolean {
  return Boolean(process.env.DECK_JOB_FUNCTION_NAME);
}

function publicDeck(item: Record<string, unknown>): Record<string, unknown> {
  const { pk: _pk, sk: _sk, entity: _entity, ...deck } = item;
  return deck;
}

/**
 * Every deck built for this run, one per report version, plus whether the
 * feature is deployed (the web app hides its button when it is not). Reads
 * are open to every signed-in user, matching getRun.
 */
async function listDecks(runId: string): Promise<HttpResponse> {
  const tableName = requireEnv('TABLE_NAME');
  const run = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.run(runId) }),
  );
  if (!run.Item) {
    return notFound(`run ${runId}`);
  }
  const decks = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)',
      ExpressionAttributeValues: { ':pk': `RUN#${runId}`, ':sk': 'DECK#' },
    }),
  );
  return json(200, {
    enabled: deckFeatureEnabled(),
    decks: (decks.Items ?? [])
      .map(publicDeck)
      .sort((a, b) => Number(a.version) - Number(b.version)),
  });
}

/**
 * Start building a slide deck from one report version (POST
 * /runs/{runId}/decks { version }). Async 202 + poll: the deck job invokes
 * the deck_generator harness, which outlasts the router's 29s budget.
 *
 * Idempotent per version: a conditional put only replaces a missing,
 * failed, or abandoned (stale pending/running) record, so concurrent clicks
 * share one job and a succeeded deck is returned as-is (200). Spend is
 * therefore capped at one successful deck per report version, which is why
 * any signed-in user may request one, like report chat.
 */
async function createDeck(runId: string, event: HttpEvent): Promise<HttpResponse> {
  const functionName = process.env.DECK_JOB_FUNCTION_NAME;
  if (!functionName) {
    return json(503, {
      error:
        'slide decks are not enabled for this deployment — add an agent named "deck_generator" to the workload',
    });
  }
  const validated = validateCreateDeck(parseBody(event));
  if (!validated.ok) {
    return badRequest(validated.error);
  }
  const { version } = validated.value;
  const tableName = requireEnv('TABLE_NAME');
  const run = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.run(runId) }),
  );
  if (!run.Item) {
    return notFound(`run ${runId}`);
  }
  if (typeof run.Item.reportArtifactKey !== 'string') {
    return json(409, {
      error:
        'this run has no report yet — a deck can be generated once the run finishes with a report',
    });
  }
  if (!reportVersionsOf(run.Item).some((entry) => entry.version === version)) {
    return notFound(`report version ${version} of run ${runId}`);
  }

  const jobId = randomUUID();
  const item = {
    ...tableKeys.deck(runId, version),
    entity: 'DECK',
    runId,
    version,
    jobId,
    status: 'pending',
    requestedBy: callerId(event) ?? 'unknown',
    createdAt: nowIso(),
  };
  const staleBefore = new Date(
    Date.now() - DECK_JOB_STALE_MINUTES * 60_000,
  ).toISOString();
  const created = await ddb
    .send(
      new PutCommand({
        TableName: tableName,
        Item: item,
        ConditionExpression:
          'attribute_not_exists(pk) OR #status = :failed OR (#status IN (:pending, :running) AND createdAt < :stale)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':failed': 'failed',
          ':pending': 'pending',
          ':running': 'running',
          ':stale': staleBefore,
        },
      }),
    )
    .then(() => true)
    .catch((error: unknown) => {
      if (isConditionalCheckFailed(error)) {
        return false;
      }
      throw error;
    });
  if (!created) {
    // A live or finished deck already exists for this version: return it.
    const existing = await ddb.send(
      new GetCommand({ TableName: tableName, Key: tableKeys.deck(runId, version) }),
    );
    return json(200, { deck: publicDeck(existing.Item ?? {}) });
  }

  try {
    await lambda.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'Event',
        Payload: JSON.stringify({ runId, version, jobId }),
      }),
    );
  } catch (error) {
    console.error('createDeck: could not start the deck job', { runId, version, error });
    // Leave a retryable record rather than a pending one nobody will run.
    await ddb
      .send(
        new UpdateCommand({
          TableName: tableName,
          Key: tableKeys.deck(runId, version),
          UpdateExpression: 'SET #status = :failed, #error = :error, finishedAt = :now',
          ConditionExpression: 'jobId = :jobId',
          ExpressionAttributeNames: { '#status': 'status', '#error': 'error' },
          ExpressionAttributeValues: {
            ':failed': 'failed',
            ':error': 'the deck job could not be started — please try again',
            ':now': nowIso(),
            ':jobId': jobId,
          },
        }),
      )
      .catch((recordError: unknown) => {
        console.error('createDeck: could not record the failure', { runId, version, recordError });
      });
    return json(502, { error: 'the deck job could not be started — please try again' });
  }
  return json(202, { deck: publicDeck(item) });
}

function publicWorkflow(item: Record<string, unknown>): Record<string, unknown> {
  const { pk: _pk, sk: _sk, gsi1pk: _g1, gsi1sk: _g2, entity: _entity, ...rest } =
    item;
  return rest;
}

/**
 * Marks a run failed when its execution ended without reaching FinalizeRun
 * (uncatchable States.Runtime failures, D-15). Returns true if reconciled.
 */
async function reconcileDeadRun(
  tableName: string,
  runId: string,
  workflowId: string,
  executionArn: string,
  startedAt?: string,
): Promise<boolean> {
  let executionStatus: string | undefined;
  try {
    const execution = await sfn.send(
      new DescribeExecutionCommand({ executionArn }),
    );
    executionStatus = execution.status;
  } catch {
    return false; // can't verify — leave the record alone
  }
  if (!executionStatus || executionStatus === 'RUNNING') {
    return false;
  }
  const finishedAt = new Date().toISOString();
  const reason = `execution ended (${executionStatus}) before finalize — uncaught workflow error`;

  const tasks = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :sk)',
      ExpressionAttributeValues: { ':pk': `RUN#${runId}`, ':sk': 'TASK#' },
    }),
  );
  for (const item of tasks.Items ?? []) {
    if (item.status === 'running' || item.status === 'pending') {
      await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: tableKeys.task(runId, String(item.taskId)),
          UpdateExpression:
            'SET #status = :status, statusReason = :reason, finishedAt = :now',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':status': item.status === 'running' ? 'failed' : 'skipped',
            ':reason': reason,
            ':now': finishedAt,
          },
        }),
      );
    }
  }
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: tableKeys.run(runId),
      UpdateExpression:
        'SET #status = :failed, statusReason = :reason, finishedAt = :now',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':failed': 'failed',
        ':reason': reason,
        ':now': finishedAt,
      },
    }),
  );
  if (startedAt) {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: tableKeys.runListItem(workflowId, startedAt, runId),
        UpdateExpression: 'SET #status = :failed, finishedAt = :now',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':failed': 'failed', ':now': finishedAt },
      }),
    );
  }
  return true;
}
