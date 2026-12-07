/**
 * planner-job — plan drafting passes the dynamic planning context and the
 * workflow id to the planner only when the dynamic_agent harness exists.
 * DynamoDB, the runtime-config loaders and the planner call are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  generatePlan: vi.fn(),
  loadDynamicPlanningContext: vi.fn(),
}));
vi.mock('../handlers-src/lib/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/common')>();
  return { ...actual, ddb: { send: mocks.ddbSend } };
});
vi.mock(
  '@agentic-platform/constructs/dist/handlers-src/lib/runtime-config',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@agentic-platform/constructs/dist/handlers-src/lib/runtime-config')
      >();
    return {
      ...actual,
      loadDeployedWorkerCatalog: vi.fn(async () => [{ name: 'web_research' }]),
      loadEffectiveModelCatalog: vi.fn(async () => undefined),
      loadAgentConfig: vi.fn(async () => undefined),
      loadDynamicPlanningContext: mocks.loadDynamicPlanningContext,
    };
  },
);
vi.mock(
  '@agentic-platform/constructs/dist/handlers-src/lib/planner-client',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@agentic-platform/constructs/dist/handlers-src/lib/planner-client')
      >();
    return { ...actual, generatePlan: mocks.generatePlan };
  },
);
import { handler } from '../handlers-src/planner-job';
const draft = {
  goal: 'g',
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
type Command = { constructor: { name: string }; input: Record<string, unknown> };
const updates = () =>
  mocks.ddbSend.mock.calls
    .map(([command]) => command as Command)
    .filter((command) => command.constructor.name === 'UpdateCommand');
describe('planner-job with dynamic agents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TABLE_NAME = 'table';
    process.env.PLANNER_HARNESS_ARN = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/planner';
    process.env.WORKER_HARNESS_MAP = JSON.stringify({ web_research: 'arn:web' });
    mocks.ddbSend.mockResolvedValue({});
    mocks.generatePlan.mockResolvedValue({ plan: draft, attempts: 1, rawText: '' });
  });
  it('passes the dynamic context and workflow id when the dynamic_agent harness exists', async () => {
    const context = { tools: ['tavily_search'], promoted: [], maxAgents: 25 };
    mocks.loadDynamicPlanningContext.mockResolvedValue(context);
    await handler({ jobId: 'job-1', workflowId: 'wf-1', goal: 'g' });
    expect(mocks.generatePlan).toHaveBeenCalledTimes(1);
    expect(mocks.generatePlan).toHaveBeenCalledWith(
      expect.objectContaining({
        dynamic: context,
        workflowId: 'wf-1',
        sessionId: 'job-1-plan-draft',
      }),
    );
    const last = updates().at(-1)!;
    expect(last.input.ExpressionAttributeValues).toMatchObject({ ':status': 'succeeded' });
  });
  it('omits dynamic and workflowId when the deployment has no dynamic_agent harness', async () => {
    mocks.loadDynamicPlanningContext.mockResolvedValue(undefined);
    await handler({ jobId: 'job-1', workflowId: 'wf-1', goal: 'g' });
    expect(mocks.generatePlan).toHaveBeenCalledTimes(1);
    const input = mocks.generatePlan.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).not.toHaveProperty('dynamic');
    expect(input).not.toHaveProperty('workflowId');
    expect(updates().at(-1)!.input.ExpressionAttributeValues).toMatchObject({
      ':status': 'succeeded',
    });
  });
});
