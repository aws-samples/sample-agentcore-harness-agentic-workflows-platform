/**
 * Dynamic agent API surface (D-34) — behavioral tests over the real router
 * dispatch: catalog promotion/edit/retire, GET /settings catalog fields,
 * GET /runs/{id} dynamic agent visibility, and savePlan's dynamic policy.
 * DynamoDB is mocked through the API's common module; the constructs
 * runtime-config loaders use their own client, so they are mocked directly
 * (keeping the real dynamicAgentPolicy).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tableKeys } from '@agentic-platform/plan-schema';
import type { HttpEvent } from '../handlers-src/lib/http';
const mocks = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  checkModelIds: vi.fn(),
  loadDeployedWorkerCatalog: vi.fn(),
  loadEffectiveModelCatalog: vi.fn(),
  loadDynamicPlanningContext: vi.fn(),
  loadAgentConfig: vi.fn(),
  sfnSend: vi.fn(),
}));
vi.mock('../handlers-src/lib/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/common')>();
  return { ...actual, ddb: { send: mocks.ddbSend } };
});
vi.mock('@aws-sdk/client-sfn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sfn')>();
  return {
    ...actual,
    SFNClient: class {
      send = mocks.sfnSend;
    },
  };
});
vi.mock('../handlers-src/lib/model-catalog-check', () => ({
  checkModelIds: mocks.checkModelIds,
}));
vi.mock(
  '@agentic-platform/constructs/dist/handlers-src/lib/runtime-config',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@agentic-platform/constructs/dist/handlers-src/lib/runtime-config')
      >();
    return {
      ...actual,
      loadDeployedWorkerCatalog: mocks.loadDeployedWorkerCatalog,
      loadEffectiveModelCatalog: mocks.loadEffectiveModelCatalog,
      loadDynamicPlanningContext: mocks.loadDynamicPlanningContext,
      loadAgentConfig: mocks.loadAgentConfig,
    };
  },
);
import { handler } from '../handlers-src/api-router';

const WORKFLOW_ID = 'wf-1';
const RUN_ID = 'run-1';
const DYNAMIC_ARN = 'arn:aws:bedrock-agentcore:ap-southeast-2:1:harness/dynamic_agent';
const DYNAMIC_TOOLS = [
  'tavily_search',
  'tavily_extract',
  'news_search',
  'browser',
  'code_interpreter',
];
const ADMIN = { username: 'admin-user', sub: 'admin-sub', 'cognito:groups': ['admin'] };
const USER = { username: 'alice', sub: 'alice-sub' };

function event(
  method: string,
  path: string,
  body: unknown,
  claims: Record<string, unknown> = ADMIN,
): HttpEvent {
  return {
    rawPath: path,
    requestContext: { http: { method }, authorizer: { jwt: { claims } } },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}
const putAgent = (name: string, body: unknown, claims?: Record<string, unknown>) =>
  event('PUT', `/settings/dynamic-agents/${name}`, body, claims);

const sourcePlan = {
  version: 1,
  goal: 'EU launch research',
  dynamicAgents: [
    {
      name: 'eu_analyst',
      description: 'EU regulation analyst',
      tools: ['tavily_search'],
      prompt: 'Analyse EU regulation for the product category.',
    },
  ],
  tasks: [
    {
      id: 't1',
      name: 'eu_rules',
      worker: 'eu_analyst',
      allowedTools: [],
      prompt: 'Summarise the EU rules that apply.',
      dependsOn: [],
    },
  ],
  report: { worker: 'report_generator', format: 'markdown', instructions: 'Assemble a brief.' },
};
const promoteBody = {
  description: 'EU regulation analyst',
  prompt: 'Analyse EU regulation for the product category.',
  tools: ['tavily_search'],
  source: { workflowId: WORKFLOW_ID, agentName: 'eu_analyst', planVersion: 2 },
};

type Command = { constructor: { name: string }; input: Record<string, unknown> };
function conditionalFailure(): Error {
  const error = new Error('conditional');
  error.name = 'ConditionalCheckFailedException';
  return error;
}
/** Route DynamoDB commands by shape so tests don't depend on call order. */
function routeDdb(handlers: {
  get?: (key: { pk: string; sk: string }) => unknown;
  query?: (pk: string) => unknown;
  put?: (input: Record<string, unknown>) => unknown;
  update?: (input: Record<string, unknown>) => unknown;
}) {
  mocks.ddbSend.mockImplementation(async (command: Command) => {
    const name = command.constructor.name;
    if (name === 'GetCommand') {
      return handlers.get?.(command.input.Key as { pk: string; sk: string }) ?? { Item: undefined };
    }
    if (name === 'QueryCommand') {
      const values = command.input.ExpressionAttributeValues as Record<string, string>;
      return handlers.query?.(values[':pk']!) ?? { Items: [] };
    }
    if (name === 'PutCommand') return handlers.put?.(command.input) ?? {};
    if (name === 'UpdateCommand') return handlers.update?.(command.input) ?? { Attributes: {} };
    throw new Error(`unexpected ddb command ${name}`);
  });
}
const sentCommands = (name: string) =>
  mocks.ddbSend.mock.calls
    .map(([command]) => command as Command)
    .filter((command) => command.constructor.name === name);

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TABLE_NAME = 'table';
  process.env.BUCKET_NAME = 'bucket';
  process.env.WORKER_HARNESS_MAP = JSON.stringify({
    web_research: 'arn:web',
    report_generator: 'arn:report',
  });
  process.env.DYNAMIC_AGENT_HARNESS_ARN = DYNAMIC_ARN;
  mocks.checkModelIds.mockResolvedValue({ invalid: [], verified: true });
  mocks.loadDeployedWorkerCatalog.mockResolvedValue([
    { name: 'web_research', tools: ['tavily_search', 'news_search'] },
    { name: 'report_generator', tools: [] },
  ]);
  mocks.loadEffectiveModelCatalog.mockResolvedValue([{ modelId: 'model-a' }]);
  mocks.loadDynamicPlanningContext.mockResolvedValue({
    tools: DYNAMIC_TOOLS,
    promoted: [],
    maxAgents: 25,
  });
  mocks.loadAgentConfig.mockResolvedValue(undefined);
});

describe('PUT /settings/dynamic-agents/{name} (promote)', () => {
  it('promotes from a saved plan version and writes an active v1 row', async () => {
    routeDdb({
      get: (key) =>
        key.pk === `WF#${WORKFLOW_ID}` && key.sk.startsWith('VER#')
          ? { Item: { plan: sourcePlan } }
          : { Item: undefined },
    });
    const response = await handler(putAgent('eu_analyst', promoteBody));
    expect(response.statusCode).toBe(201);
    const [get] = sentCommands('GetCommand');
    expect(get!.input.Key).toEqual({
      pk: `WF#${WORKFLOW_ID}`,
      sk: expect.stringMatching(/^VER#0*2$/),
    });
    const [put] = sentCommands('PutCommand');
    expect(put!.input.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(put!.input.Item).toMatchObject({
      pk: 'AGENT_CATALOG',
      sk: 'AGENT#eu_analyst',
      entity: 'CATALOG_AGENT',
      name: 'eu_analyst',
      status: 'active',
      version: 1,
      tools: ['tavily_search'],
      source: promoteBody.source,
      promotedBy: 'admin-user',
    });
    const body = JSON.parse(response.body);
    expect(body).toMatchObject({ name: 'eu_analyst', status: 'active', version: 1 });
    expect(body.pk).toBeUndefined();
    expect(body.entity).toBeUndefined();
  });

  it('promotes from a run of the same workflow', async () => {
    routeDdb({
      get: (key) =>
        key.pk === `RUN#${RUN_ID}`
          ? { Item: { runId: RUN_ID, workflowId: WORKFLOW_ID, plan: sourcePlan } }
          : { Item: undefined },
    });
    const response = await handler(
      putAgent('eu_analyst', {
        ...promoteBody,
        source: { workflowId: WORKFLOW_ID, agentName: 'eu_analyst', runId: RUN_ID },
      }),
    );
    expect(response.statusCode).toBe(201);
    expect(sentCommands('PutCommand')).toHaveLength(1);
  });

  it('403s a non-admin before touching AWS', async () => {
    const response = await handler(putAgent('eu_analyst', promoteBody, USER));
    expect(response.statusCode).toBe(403);
    expect(mocks.ddbSend).not.toHaveBeenCalled();
  });

  it('503s when the deployment has no dynamic_agent harness', async () => {
    delete process.env.DYNAMIC_AGENT_HARNESS_ARN;
    const response = await handler(putAgent('eu_analyst', promoteBody));
    expect(response.statusCode).toBe(503);
    expect(JSON.parse(response.body).error).toMatch(/not enabled/);
    expect(mocks.ddbSend).not.toHaveBeenCalled();
  });

  it('404s a source plan version that does not exist', async () => {
    routeDdb({ get: () => ({ Item: undefined }) });
    const response = await handler(putAgent('eu_analyst', promoteBody));
    expect(response.statusCode).toBe(404);
    expect(sentCommands('PutCommand')).toHaveLength(0);
  });

  it('400s when the source plan does not define the agent', async () => {
    routeDdb({ get: () => ({ Item: { plan: { ...sourcePlan, dynamicAgents: [] } } }) });
    const response = await handler(putAgent('eu_analyst', promoteBody));
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toMatch(/eu_analyst/);
    expect(sentCommands('PutCommand')).toHaveLength(0);
  });

  it('400s a run that belongs to another workflow', async () => {
    routeDdb({
      get: () => ({ Item: { runId: RUN_ID, workflowId: 'wf-other', plan: sourcePlan } }),
    });
    const response = await handler(
      putAgent('eu_analyst', {
        ...promoteBody,
        source: { workflowId: WORKFLOW_ID, agentName: 'eu_analyst', runId: RUN_ID },
      }),
    );
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toMatch(/does not belong/);
    expect(sentCommands('PutCommand')).toHaveLength(0);
  });

  it('400s a name equal to a system worker', async () => {
    routeDdb({});
    const response = await handler(putAgent('web_research', promoteBody));
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).issues.join('\n')).toMatch(/clashes with a system worker/);
    expect(mocks.ddbSend).not.toHaveBeenCalled();
  });

  it('400s an unknown tool and lists the dynamic tool set', async () => {
    routeDdb({});
    const response = await handler(
      putAgent('eu_analyst', { ...promoteBody, tools: ['tavily_search', 'made_up_tool'] }),
    );
    expect(response.statusCode).toBe(400);
    const issues = JSON.parse(response.body).issues.join('\n');
    expect(issues).toMatch(/made_up_tool/);
    expect(issues).toContain(DYNAMIC_TOOLS.join(', '));
  });

  it('400s a model id Bedrock does not know', async () => {
    routeDdb({});
    mocks.checkModelIds.mockResolvedValue({ invalid: ['model-a'], verified: true });
    const response = await handler(putAgent('eu_analyst', { ...promoteBody, model: 'model-a' }));
    expect(response.statusCode).toBe(400);
    expect(mocks.checkModelIds).toHaveBeenCalledWith(['model-a']);
  });

  it('409s when the catalog name already exists', async () => {
    routeDdb({
      get: () => ({ Item: { plan: sourcePlan } }),
      put: () => {
        throw conditionalFailure();
      },
    });
    const response = await handler(putAgent('eu_analyst', promoteBody));
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).error).toMatch(/already exists/);
  });
});

describe('PUT /settings/dynamic-agents/{name} (edit and restore)', () => {
  it('409s an edit with a stale baseVersion', async () => {
    routeDdb({
      update: () => {
        throw conditionalFailure();
      },
    });
    const response = await handler(
      putAgent('eu_analyst', { prompt: 'Sharper brief.', baseVersion: 1 }),
    );
    expect(response.statusCode).toBe(409);
    const [update] = sentCommands('UpdateCommand');
    expect(update!.input.ConditionExpression).toBe('attribute_exists(pk) AND #version = :base');
    expect(update!.input.ExpressionAttributeValues).toMatchObject({ ':base': 1, ':next': 2 });
  });

  it('replaces the definition and removes omitted optional fields', async () => {
    routeDdb({
      update: (input) => ({
        Attributes: {
          pk: 'AGENT_CATALOG',
          sk: 'AGENT#eu_analyst',
          entity: 'CATALOG_AGENT',
          name: 'eu_analyst',
          prompt: (input.ExpressionAttributeValues as Record<string, unknown>)[':prompt'],
          status: 'active',
          version: 3,
        },
      }),
    });
    const response = await handler(
      putAgent('eu_analyst', { prompt: 'Sharper brief.', tools: [], baseVersion: 2 }),
    );
    expect(response.statusCode).toBe(200);
    const [update] = sentCommands('UpdateCommand');
    const expression = String(update!.input.UpdateExpression);
    expect(expression).toContain('#prompt = :prompt');
    expect(expression).toContain('#tools = :tools');
    expect(expression).toMatch(/REMOVE .*#description/);
    expect(expression).toMatch(/REMOVE .*#basedOn/);
    expect(expression).not.toContain('#status');
    expect(JSON.parse(response.body)).toEqual({
      name: 'eu_analyst',
      prompt: 'Sharper brief.',
      status: 'active',
      version: 3,
    });
  });

  it('restores a retired row when status is active', async () => {
    routeDdb({ update: () => ({ Attributes: { name: 'eu_analyst', status: 'active' } }) });
    const response = await handler(
      putAgent('eu_analyst', { prompt: 'p', baseVersion: 4, status: 'active' }),
    );
    expect(response.statusCode).toBe(200);
    const [update] = sentCommands('UpdateCommand');
    expect(String(update!.input.UpdateExpression)).toContain('#status = :active');
    expect(update!.input.ExpressionAttributeValues).toMatchObject({ ':active': 'active' });
  });
});

describe('DELETE /settings/dynamic-agents/{name}', () => {
  it('retires an existing catalog agent', async () => {
    routeDdb({});
    const response = await handler(event('DELETE', '/settings/dynamic-agents/eu_analyst', undefined));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ name: 'eu_analyst', status: 'retired' });
    const [update] = sentCommands('UpdateCommand');
    expect(update!.input.Key).toEqual({ pk: 'AGENT_CATALOG', sk: 'AGENT#eu_analyst' });
    expect(update!.input.ExpressionAttributeValues).toMatchObject({ ':retired': 'retired' });
  });

  it('404s a missing catalog agent', async () => {
    routeDdb({
      update: () => {
        throw conditionalFailure();
      },
    });
    const response = await handler(event('DELETE', '/settings/dynamic-agents/nope', undefined));
    expect(response.statusCode).toBe(404);
  });

  it('403s a non-admin', async () => {
    const response = await handler(
      event('DELETE', '/settings/dynamic-agents/eu_analyst', undefined, USER),
    );
    expect(response.statusCode).toBe(403);
    expect(mocks.ddbSend).not.toHaveBeenCalled();
  });
});

describe('GET /settings', () => {
  it('returns the dynamic agent flag, tool set, and catalog', async () => {
    routeDdb({
      query: (pk) =>
        pk === 'CONFIG'
          ? {
              Items: [
                { pk: 'CONFIG', sk: 'AGENT#web_research', name: 'web_research' },
                {
                  pk: 'CONFIG',
                  sk: 'AGENT#dynamic_agent',
                  name: 'dynamic_agent',
                  defaultTools: DYNAMIC_TOOLS,
                },
              ],
            }
          : pk === 'AGENT_CATALOG'
            ? {
                Items: [
                  { pk, sk: 'AGENT#zeta', entity: 'CATALOG_AGENT', name: 'zeta', status: 'retired' },
                  { pk, sk: 'AGENT#alpha', entity: 'CATALOG_AGENT', name: 'alpha', status: 'active' },
                ],
              }
            : { Items: [] },
    });
    const response = await handler(event('GET', '/settings', undefined, USER));
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.dynamicAgentsEnabled).toBe(true);
    expect(body.dynamicAgentTools).toEqual(DYNAMIC_TOOLS);
    expect(body.dynamicAgentCatalog).toEqual([
      { name: 'alpha', status: 'active' },
      { name: 'zeta', status: 'retired' },
    ]);
    // dynamic_agent stays in the agents list (its prompt is admin-tunable).
    expect(body.agents.map((agent: { name: string }) => agent.name)).toContain('dynamic_agent');
  });

  it('reports the feature off with no catalog read when the env is unset', async () => {
    delete process.env.DYNAMIC_AGENT_HARNESS_ARN;
    routeDdb({ query: () => ({ Items: [] }) });
    const response = await handler(event('GET', '/settings', undefined, USER));
    const body = JSON.parse(response.body);
    expect(body).toMatchObject({
      dynamicAgentsEnabled: false,
      dynamicAgentTools: [],
      dynamicAgentCatalog: [],
    });
    expect(sentCommands('QueryCommand')).toHaveLength(1);
  });
});

describe('GET /runs/{runId}', () => {
  it('returns the run plan\'s dynamic agents and task workers without the plan', async () => {
    routeDdb({
      get: () => ({
        Item: {
          pk: `RUN#${RUN_ID}`,
          sk: 'META',
          runId: RUN_ID,
          workflowId: WORKFLOW_ID,
          status: 'succeeded',
          replanned: true,
          plan: sourcePlan,
        },
      }),
      query: () => ({ Items: [] }),
    });
    const response = await handler(event('GET', `/runs/${RUN_ID}`, undefined, USER));
    expect(response.statusCode).toBe(200);
    const { run } = JSON.parse(response.body);
    expect(run.plan).toBeUndefined();
    expect(run.dynamicAgents).toEqual(sourcePlan.dynamicAgents);
    expect(run.taskWorkers).toEqual({ t1: 'eu_analyst' });
  });
  it('returns the replan provenance PrepareRun recorded (D-36)', async () => {
    const changes = [{ name: 'eu_analyst', change: 'changed', fields: ['prompt'] }];
    routeDdb({
      get: () => ({
        Item: {
          pk: `RUN#${RUN_ID}`,
          sk: 'META',
          runId: RUN_ID,
          workflowId: WORKFLOW_ID,
          planVersion: 2,
          status: 'succeeded',
          replanned: true,
          startingPlanVersion: 2,
          plannerAttempts: 2,
          dynamicAgentChanges: changes,
          plan: sourcePlan,
        },
      }),
      query: () => ({ Items: [] }),
    });
    const response = await handler(event('GET', `/runs/${RUN_ID}`, undefined, USER));
    const { run } = JSON.parse(response.body);
    expect(run).toMatchObject({
      planVersion: 2,
      replanned: true,
      startingPlanVersion: 2,
      plannerAttempts: 2,
      dynamicAgentChanges: changes,
    });
  });
});

describe('PUT /workflows/{id}/plan with dynamic agents', () => {
  beforeEach(() => {
    // eu_analyst is already in the catalog, promoted from wf-1.
    mocks.loadDynamicPlanningContext.mockResolvedValue({
      tools: DYNAMIC_TOOLS,
      promoted: [
        { name: 'eu_analyst', kind: 'promoted', source: { workflowId: WORKFLOW_ID } },
      ],
      maxAgents: 25,
    });
    routeDdb({
      get: (key) => ({ Item: { workflowId: key.pk.slice(3), latestVersion: 1, createdBy: 'admin-user' } }),
    });
  });

  it('accepts a plan redefining a catalog agent promoted from the same workflow', async () => {
    const response = await handler(
      event('PUT', `/workflows/${WORKFLOW_ID}/plan`, { plan: sourcePlan }),
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ version: 2 });
    const [put] = sentCommands('PutCommand');
    expect((put!.input.Item as { plan: unknown }).plan).toMatchObject({
      dynamicAgents: sourcePlan.dynamicAgents,
    });
  });

  it('rejects the same plan under another workflow (name clash)', async () => {
    const response = await handler(event('PUT', '/workflows/wf-2/plan', { plan: sourcePlan }));
    expect(response.statusCode).toBe(422);
    expect(JSON.parse(response.body).issues.join('\n')).toMatch(
      /dynamicAgents\.eu_analyst\.name: .*clashes with a catalog agent/,
    );
    expect(sentCommands('PutCommand')).toHaveLength(0);
  });

  it('rejects dynamic agents when the feature is off', async () => {
    mocks.loadDynamicPlanningContext.mockResolvedValue(undefined);
    const response = await handler(
      event('PUT', `/workflows/${WORKFLOW_ID}/plan`, { plan: sourcePlan }),
    );
    expect(response.statusCode).toBe(422);
    expect(JSON.parse(response.body).issues.join('\n')).toMatch(/not enabled/);
  });
});
describe('POST /workflows/{id}/run with dynamic agents', () => {
  beforeEach(() => {
    process.env.STATE_MACHINE_ARN = 'arn:aws:states:ap-southeast-2:1:stateMachine:wf';
    mocks.sfnSend.mockResolvedValue({ executionArn: 'arn:exec' });
    // eu_analyst was promoted from wf-1 after wf-2 saved a plan defining it.
    mocks.loadDynamicPlanningContext.mockResolvedValue({
      tools: DYNAMIC_TOOLS,
      promoted: [
        { name: 'eu_analyst', kind: 'promoted', source: { workflowId: WORKFLOW_ID } },
      ],
      maxAgents: 25,
    });
    routeDdb({
      get: (key) => {
        if (key.pk === 'WF#wf-2' && key.sk === 'META') {
          return { Item: { workflowId: 'wf-2', latestVersion: 1, createdBy: 'admin-user' } };
        }
        const version = tableKeys.planVersion('wf-2', 1);
        if (key.pk === version.pk && key.sk === version.sk) {
          return { Item: { plan: sourcePlan } };
        }
        return { Item: undefined };
      },
    });
  });
  it('runs a saved plan whose agent name was promoted later (no clash re-check)', async () => {
    const response = await handler(event('POST', '/workflows/wf-2/run', undefined));
    expect(response.statusCode).toBe(202);
    expect(JSON.parse(response.body)).toEqual({ executionArn: 'arn:exec' });
    expect(mocks.sfnSend).toHaveBeenCalledTimes(1);
  });
});
