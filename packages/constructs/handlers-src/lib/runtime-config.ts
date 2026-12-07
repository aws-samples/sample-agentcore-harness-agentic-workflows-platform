/**
 * Runtime configuration resolution (runtime-configurable prompts, D-19).
 *
 * Agent prompts and org settings live in the CONFIG partition of the
 * single table: deploy seeds each agent's defaults (AgenticFoundation
 * custom resource), admins write overrides via the API. Handlers resolve
 * the effective values here — deployed defaults always remain the fallback,
 * so a missing or partial record can never break a run.
 */
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  AGENT_CATALOG_PK,
  DYNAMIC_AGENT_NAME,
  MAX_DYNAMIC_AGENTS,
  tableKeys,
  type CatalogAgentRecord,
  type CatalogModel,
  type CatalogWorker,
  type DynamicAgentPolicy,
} from '@agentic-platform/plan-schema';
import { ddb } from './common';

export interface AgentConfigItem {
  name?: string;
  description?: string;
  defaultInstructions?: string;
  defaultModelId?: string;
  /** Deployed limits.maxTokens; re-applied on per-invocation model overrides. */
  defaultMaxTokens?: number;
  /** Deployed tool names (gateway tools plus `browser` / `code_interpreter`). */
  defaultTools?: string[];
  /** Deployed thinkingEffort (planner path; CFN can't express it). */
  defaultThinkingEffort?: ThinkingEffort;
  instructionsOverride?: string;
  /** Admin-set model replacing the deployed default. */
  modelOverride?: string;
  /** Admin-set thinking effort; 'off' disables; absent = deployed default. */
  thinkingEffortOverride?: 'off' | ThinkingEffort;
}

export type ThinkingEffort = 'low' | 'medium' | 'high';

/** Per-invocation Bedrock model override, SDK/SFN-agnostic shape. */
export interface ResolvedModelInvocation {
  modelId: string;
  maxTokens?: number;
  /** Present → enable Anthropic adaptive thinking at this effort. */
  thinkingEffort?: ThinkingEffort;
}

/**
 * Resolve the effective per-invocation model config for an agent from its
 * runtime config record. Returns undefined when the deployed harness config
 * applies unchanged (no admin model override, no thinking effort) — callers
 * then omit the Model override entirely, which is the verified base path.
 *
 * Precedence: admin override > deployed default. thinkingEffortOverride of
 * 'off' disables thinking even when a deployed default exists.
 */
export function resolveModelInvocation(
  config: AgentConfigItem | undefined,
): ResolvedModelInvocation | undefined {
  if (!config) {
    return undefined;
  }
  const effort =
    config.thinkingEffortOverride !== undefined
      ? config.thinkingEffortOverride
      : config.defaultThinkingEffort;
  const thinking = effort && effort !== 'off' ? effort : undefined;
  const modelId = config.modelOverride ?? config.defaultModelId;
  if ((!config.modelOverride && !thinking) || !modelId) {
    return undefined;
  }
  return {
    modelId,
    // A model override REPLACES the deployed bedrockModelConfig — always
    // carry the deployed output cap (MaxTokensReached live finding).
    ...(config.defaultMaxTokens !== undefined
      ? { maxTokens: config.defaultMaxTokens }
      : {}),
    ...(thinking ? { thinkingEffort: thinking } : {}),
  };
}

/** Raw agent config record; undefined when never seeded (e.g. ARN workers). */
export async function loadAgentConfig(
  tableName: string,
  agentName: string,
): Promise<AgentConfigItem | undefined> {
  const record = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: tableKeys.agentConfig(agentName),
    }),
  );
  return record.Item as AgentConfigItem | undefined;
}

/**
 * Deploy-seeded worker catalog (names + descriptions + tool scopes) for
 * planner grounding (D-14) and plan validation. Seeded by AgenticFoundation
 * on every deploy; lives in the table because rich worker descriptions
 * exceeded Lambda's 4KB env limit (live deploy finding). Returns undefined
 * when the item is missing — callers fall back to WORKER_HARNESS_MAP names.
 */
export async function loadDeployedWorkerCatalog(
  tableName: string,
): Promise<CatalogWorker[] | undefined> {
  const record = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.workerCatalog() }),
  );
  const raw = record.Item?.catalog;
  if (typeof raw !== 'string') {
    return undefined;
  }
  const parsed = JSON.parse(raw) as CatalogWorker[];
  return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
}

/**
 * Effective model catalog: the org's admin-set override wins; the deployed
 * MODEL_CATALOG env is the fallback; undefined disables per-task models.
 */
export async function loadEffectiveModelCatalog(
  tableName: string,
): Promise<CatalogModel[] | undefined> {
  const record = await ddb.send(
    new GetCommand({ TableName: tableName, Key: tableKeys.orgSettings() }),
  );
  const override = record.Item?.modelCatalog as CatalogModel[] | undefined;
  if (Array.isArray(override) && override.length > 0) {
    return override;
  }
  const envJson = process.env.MODEL_CATALOG;
  return envJson ? (JSON.parse(envJson) as CatalogModel[]) : undefined;
}

/**
 * Active promoted (reusable) dynamic agents from the AGENT_CATALOG
 * partition, shaped as catalog workers for planner grounding and plan
 * validation. Retired rows are skipped.
 */
export async function loadPromotedCatalog(
  tableName: string,
): Promise<CatalogWorker[]> {
  const promoted: CatalogWorker[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': AGENT_CATALOG_PK },
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }),
    );
    for (const raw of page.Items ?? []) {
      const item = raw as CatalogAgentRecord;
      if (item.status !== 'active') continue;
      promoted.push({
        name: item.name,
        ...(item.description !== undefined ? { description: item.description } : {}),
        ...(item.tools !== undefined ? { tools: item.tools } : {}),
        kind: 'promoted',
        source: { workflowId: item.source.workflowId },
      });
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return promoted;
}

/** One active promoted dynamic agent; undefined when missing or retired. */
export async function loadCatalogAgent(
  tableName: string,
  name: string,
): Promise<CatalogAgentRecord | undefined> {
  const record = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: tableKeys.catalogAgent(name),
    }),
  );
  const item = record.Item as CatalogAgentRecord | undefined;
  return item?.status === 'active' ? item : undefined;
}

/** What the planner and plan validation need to know about dynamic agents. */
export interface DynamicPlanningContext {
  /** The dynamic tool set: the dynamic_agent harness's deployed tools. */
  tools: string[];
  /** Active promoted catalog agents. */
  promoted: CatalogWorker[];
  /** Maximum dynamic agents one plan may define. */
  maxAgents: number;
}

/**
 * Dynamic agent planning context, or undefined when the deployment has no
 * dynamic_agent harness (DYNAMIC_AGENT_HARNESS_ARN unset) — the feature is
 * then off and plans may only use system workers.
 */
export async function loadDynamicPlanningContext(
  tableName: string,
): Promise<DynamicPlanningContext | undefined> {
  if (!process.env.DYNAMIC_AGENT_HARNESS_ARN) {
    return undefined;
  }
  const [config, promoted] = await Promise.all([
    loadAgentConfig(tableName, DYNAMIC_AGENT_NAME),
    loadPromotedCatalog(tableName),
  ]);
  return {
    tools: config?.defaultTools ?? [],
    promoted,
    maxAgents: MAX_DYNAMIC_AGENTS,
  };
}

/**
 * The validation policy for a planning context, built the same way by the
 * planner, PrepareRun and the API. Undefined context → undefined policy
 * (dynamic agents rejected).
 */
export function dynamicAgentPolicy(
  context: DynamicPlanningContext | undefined,
  opts: { checkClashes: boolean; workflowId?: string | undefined },
): DynamicAgentPolicy | undefined {
  if (!context) {
    return undefined;
  }
  return {
    promoted: context.promoted,
    tools: context.tools,
    checkClashes: opts.checkClashes,
    ...(opts.workflowId !== undefined ? { workflowId: opts.workflowId } : {}),
  };
}
