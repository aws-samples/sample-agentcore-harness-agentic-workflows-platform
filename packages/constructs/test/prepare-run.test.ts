/**
 * PrepareRun — replan-each-run passes the dynamic planning context and the
 * workflow id to the planner only when the dynamic_agent harness exists, and
 * starts the replan from the latest saved plan (D-36).
 * DynamoDB and the planner call are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_CATALOG_PK,
  MAX_DYNAMIC_AGENTS,
  tableKeys,
  type PlanDocument,
} from '@agentic-platform/plan-schema';
const mocks = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  generatePlan: vi.fn(),
}));
vi.mock('../handlers-src/lib/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/common')>();
  return { ...actual, ddb: { send: mocks.ddbSend } };
});
vi.mock('../handlers-src/lib/planner-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/planner-client')>();
  return { ...actual, generatePlan: mocks.generatePlan };
});
import { handler } from '../handlers-src/prepare-run';
const DYNAMIC_ARN = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/dynamic_agent';
const generatedPlan: PlanDocument = {
  goal: 'Map the market.',
  tasks: [
    {
      id: 'scan',
      name: 'Scan competitors',
      worker: 'web_research',
      prompt: 'Find the main competitors.',
      dependsOn: [],
      allowedTools: [],
    },
  ],
  report: { worker: 'report_generator', format: 'markdown', instructions: 'Write it.' },
};
const catalogRow = (name: string, status: 'active' | 'retired') => ({
  ...tableKeys.catalogAgent(name),
  name,
  description: `${name} description`,
  tools: ['tavily_search'],
  prompt: `Act as ${name}.`,
  status,
  version: 1,
  source: { workflowId: 'wf-src', planVersion: 1, agentName: name },
  promotedAt: '2025-01-01T00:00:00.000Z',
});
const sameKey = (a: { pk: string; sk: string } | undefined, b: { pk: string; sk: string }) =>
  a?.pk === b.pk && a?.sk === b.sk;
function routeDdb(
  options: { planMode?: string; savedPlan?: unknown } = {},
) {
  mocks.ddbSend.mockImplementation(
    async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = command.constructor.name;
      const key = command.input.Key as { pk: string; sk: string } | undefined;
      if (name === 'GetCommand') {
        if (sameKey(key, tableKeys.workflowMeta('wf-1'))) {
          return {
            Item: {
              workflowId: 'wf-1',
              goal: 'Map the market.',
              planMode: options.planMode ?? 'replan-each-run',
              latestVersion: 1,
            },
          };
        }
        if (sameKey(key, tableKeys.planVersion('wf-1', 1))) {
          return { Item: options.savedPlan ? { plan: options.savedPlan } : undefined };
        }
        if (sameKey(key, tableKeys.agentConfig('dynamic_agent'))) {
          return { Item: { defaultTools: ['tavily_search', 'browser'] } };
        }
        return { Item: undefined };
      }
      if (name === 'QueryCommand') {
        expect(command.input.ExpressionAttributeValues).toEqual({ ':pk': AGENT_CATALOG_PK });
        return {
          Items: [catalogRow('eu_analyst', 'active'), catalogRow('old_agent', 'retired')],
        };
      }
      return {};
    },
  );
}
const sentCommands = () =>
  mocks.ddbSend.mock.calls.map(
    ([command]) => (command as { constructor: { name: string } }).constructor.name,
  );
const event = { input: { workflowId: 'wf-1' }, executionName: 'run-1', executionArn: 'arn:exec' };
describe('PrepareRun replan with dynamic agents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TABLE_NAME = 'table';
    process.env.PLANNER_HARNESS_ARN = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/planner';
    process.env.WORKER_HARNESS_MAP = JSON.stringify({ web_research: 'arn:research' });
    mocks.generatePlan.mockResolvedValue({ plan: generatedPlan, attempts: 1, rawText: '' });
    routeDdb();
  });
  afterEach(() => {
    delete process.env.DYNAMIC_AGENT_HARNESS_ARN;
  });
  it('passes the dynamic context and workflow id when the dynamic_agent harness exists', async () => {
    process.env.DYNAMIC_AGENT_HARNESS_ARN = DYNAMIC_ARN;
    const result = await handler(event);
    expect(result.runId).toBe('run-1');
    expect(mocks.generatePlan).toHaveBeenCalledTimes(1);
    expect(mocks.generatePlan).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: 'wf-1',
        sessionId: 'run-1-replanner',
        dynamic: {
          tools: ['tavily_search', 'browser'],
          promoted: [
            {
              name: 'eu_analyst',
              description: 'eu_analyst description',
              tools: ['tavily_search'],
              kind: 'promoted',
              source: { workflowId: 'wf-src' },
            },
          ],
          maxAgents: MAX_DYNAMIC_AGENTS,
        },
      }),
    );
  });
  it('omits dynamic and workflowId when the deployment has no dynamic_agent harness', async () => {
    delete process.env.DYNAMIC_AGENT_HARNESS_ARN;
    await handler(event);
    expect(mocks.generatePlan).toHaveBeenCalledTimes(1);
    const input = mocks.generatePlan.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).not.toHaveProperty('dynamic');
    expect(input).not.toHaveProperty('workflowId');
    expect(sentCommands()).not.toContain('QueryCommand');
  });
});
const savedPlan: PlanDocument = {
  version: 1,
  goal: 'Map the market.',
  dynamicAgents: [
    { name: 'eu_analyst_local', description: 'EU pricing', tools: ['tavily_search'], prompt: 'Saved prompt.' },
    { name: 'old_scout', tools: [], prompt: 'Scout.' },
  ],
  tasks: [
    {
      id: 'eu',
      name: 'EU pricing',
      worker: 'eu_analyst_local',
      prompt: 'Compare EU prices.',
      dependsOn: [],
      allowedTools: [],
    },
    {
      id: 'scout',
      name: 'Scout',
      worker: 'old_scout',
      prompt: 'Scout the field.',
      dependsOn: [],
      allowedTools: [],
    },
  ],
  report: { worker: 'report_generator', format: 'markdown', instructions: 'Write it.' },
};
const replannedPlan: PlanDocument = {
  ...savedPlan,
  dynamicAgents: [
    { name: 'eu_analyst_local', description: 'EU pricing', tools: ['tavily_search'], prompt: 'Edited prompt.' },
    { name: 'new_writer', tools: [], prompt: 'Write.' },
  ],
  tasks: [
    { ...savedPlan.tasks[0]! },
    { id: 'write', name: 'Write', worker: 'new_writer', prompt: 'Write it up.', dependsOn: [], allowedTools: [] },
  ],
};
type SentItem = Record<string, unknown> & { entity?: string };
const putItems = (): SentItem[] =>
  mocks.ddbSend.mock.calls
    .map(([command]) => command as { constructor: { name: string }; input: { Item?: SentItem } })
    .filter((command) => command.constructor.name === 'PutCommand')
    .map((command) => command.input.Item!);
describe('PrepareRun replan from the saved plan (D-36)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TABLE_NAME = 'table';
    process.env.PLANNER_HARNESS_ARN = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/planner';
    process.env.WORKER_HARNESS_MAP = JSON.stringify({ web_research: 'arn:research' });
    process.env.DYNAMIC_AGENT_HARNESS_ARN = DYNAMIC_ARN;
  });
  afterEach(() => {
    delete process.env.DYNAMIC_AGENT_HARNESS_ARN;
  });
  it('gives the planner the latest saved plan and records the replan on the run', async () => {
    routeDdb({ savedPlan: JSON.stringify(savedPlan) });
    mocks.generatePlan.mockResolvedValue({ plan: replannedPlan, attempts: 2, rawText: '' });
    await handler(event);
    expect(mocks.generatePlan).toHaveBeenCalledWith(
      expect.objectContaining({ startingPlan: { version: 1, plan: savedPlan } }),
    );
    const run = putItems().find((item) => item.entity === 'RUN')!;
    expect(run).toMatchObject({
      planVersion: 1,
      replanned: true,
      startingPlanVersion: 1,
      plannerAttempts: 2,
      plan: replannedPlan,
      dynamicAgentChanges: [
        { name: 'eu_analyst_local', change: 'changed', fields: ['prompt'] },
        { name: 'old_scout', change: 'dropped' },
        { name: 'new_writer', change: 'added' },
      ],
    });
    const listItem = putItems().find((item) => item.entity === 'RUN_LIST')!;
    expect(listItem).toMatchObject({ replanned: true, startingPlanVersion: 1, planVersion: 1 });
  });
  it('replans from the goal alone when the saved plan no longer parses', async () => {
    routeDdb({ savedPlan: { version: 1, goal: 'Map the market.', tasks: [] } });
    mocks.generatePlan.mockResolvedValue({ plan: generatedPlan, attempts: 1, rawText: '' });
    await handler(event);
    const input = mocks.generatePlan.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).not.toHaveProperty('startingPlan');
    const run = putItems().find((item) => item.entity === 'RUN')!;
    expect(run).toMatchObject({ replanned: true, plannerAttempts: 1 });
    expect(run).not.toHaveProperty('startingPlanVersion');
    expect(run).not.toHaveProperty('dynamicAgentChanges');
  });
  it('leaves static runs unchanged: no planner call and no replan fields', async () => {
    routeDdb({ planMode: 'static', savedPlan: savedPlan });
    await handler(event);
    expect(mocks.generatePlan).not.toHaveBeenCalled();
    const run = putItems().find((item) => item.entity === 'RUN')!;
    expect(run).toMatchObject({ planVersion: 1, replanned: false, plan: savedPlan });
    for (const field of ['startingPlanVersion', 'plannerAttempts', 'dynamicAgentChanges']) {
      expect(run).not.toHaveProperty(field);
    }
    const listItem = putItems().find((item) => item.entity === 'RUN_LIST')!;
    expect(listItem).not.toHaveProperty('replanned');
  });
});
