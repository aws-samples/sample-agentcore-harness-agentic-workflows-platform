/**
 * PrepareTaskInput — harness and override resolution for system workers,
 * inline dynamic agents and promoted catalog agents, with DynamoDB mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  composeDynamicSystemPrompt,
  type DynamicAgent,
  type PlanDocument,
} from '@agentic-platform/plan-schema';

const mocks = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  getArtifactText: vi.fn(),
}));

vi.mock('../handlers-src/lib/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../handlers-src/lib/common')>();
  return {
    ...actual,
    ddb: { send: mocks.ddbSend },
    getArtifactText: mocks.getArtifactText,
  };
});

import { handler } from '../handlers-src/prepare-task-input';

const RUN_ID = 'run-0001';
const WORKFLOW_ID = 'wf-1';
const RESEARCH_ARN = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/web_research';
const REPORT_ARN = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/report_generator';
const DYNAMIC_ARN = 'arn:aws:bedrock-agentcore:us-east-1:1:harness/dynamic_agent';

const pricingAgent: DynamicAgent = {
  name: 'pricing_analyst',
  description: 'Compares competitor pricing.',
  tools: ['tavily_search', 'code_interpreter'],
  prompt: 'Compare list prices across the competitors named in the goal.',
};

function plan(overrides: Partial<PlanDocument> = {}): PlanDocument {
  return {
    goal: 'Map the market.',
    tasks: [
      {
        id: 'scan',
        name: 'Scan competitors',
        worker: 'web_research',
        prompt: 'Find the main competitors.',
        dependsOn: [],
        allowedTools: ['tavily_search'],
      },
      {
        id: 'prices',
        name: 'Compare prices',
        worker: 'pricing_analyst',
        prompt: 'Compare their prices.',
        dependsOn: [],
        allowedTools: [],
      },
    ],
    report: { worker: 'report_generator', format: 'markdown', instructions: 'Write it.' },
    dynamicAgents: [pricingAgent],
    ...overrides,
  } as PlanDocument;
}

type Item = Record<string, unknown> | undefined;
interface Tables {
  run?: Item;
  configs?: Record<string, Item>;
  catalog?: Record<string, Item>;
}

/** Route DynamoDB commands by key so tests do not depend on call order. */
function routeDdb(tables: Tables) {
  mocks.ddbSend.mockImplementation(
    async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = command.constructor.name;
      const key = command.input.Key as { pk: string; sk: string } | undefined;
      if (name === 'UpdateCommand') return { Attributes: {} };
      if (name !== 'GetCommand' || !key) {
        throw new Error(`unexpected ddb command ${name}`);
      }
      if (key.pk === `RUN#${RUN_ID}` && key.sk === 'META') {
        return { Item: tables.run };
      }
      if (key.pk === `RUN#${RUN_ID}` && key.sk.startsWith('TASK#')) {
        return { Item: { status: 'succeeded' } };
      }
      if (key.pk === 'CONFIG') {
        return { Item: tables.configs?.[key.sk.slice('AGENT#'.length)] };
      }
      if (key.pk === 'AGENT_CATALOG') {
        return { Item: tables.catalog?.[key.sk.slice('AGENT#'.length)] };
      }
      throw new Error(`unexpected key ${key.pk}/${key.sk}`);
    },
  );
}

const dynamicConfig = {
  defaultInstructions: 'Envelope rules.',
  defaultModelId: 'model-default',
  defaultMaxTokens: 8000,
};

function catalogReads(): string[] {
  return mocks.ddbSend.mock.calls
    .map(([command]) => (command.input.Key as { pk?: string; sk?: string } | undefined))
    .filter((key) => key?.pk === 'AGENT_CATALOG')
    .map((key) => key?.sk as string);
}

const run = (taskId: string) => handler({ runId: RUN_ID, workflowId: WORKFLOW_ID, taskId });

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TABLE_NAME = 'table';
  process.env.BUCKET_NAME = 'bucket';
  process.env.WORKER_HARNESS_MAP = JSON.stringify({
    web_research: RESEARCH_ARN,
    report_generator: REPORT_ARN,
  });
  process.env.DYNAMIC_AGENT_HARNESS_ARN = DYNAMIC_ARN;
});

describe('PrepareTaskInput system workers', () => {
  it('keeps the base output shape and never reads the catalog', async () => {
    routeDdb({ run: { plan: plan() }, configs: {} });
    const result = await run('scan');
    expect(result.skip).toBe(false);
    if (result.skip) return;
    expect(Object.keys(result.taskInput).sort()).toEqual(
      ['allowedTools', 'harnessArn', 'messages', 'sessionId'].sort(),
    );
    expect(result.taskInput.harnessArn).toBe(RESEARCH_ARN);
    expect(result.taskInput.allowedTools).toEqual(['tavily_search']);
    expect(result.taskInput.sessionId).toBe(`${RUN_ID}-scan`);
    expect(result.taskInput.messages[0]?.Content[0]?.Text).toContain(
      'Find the main competitors.',
    );
    expect(catalogReads()).toEqual([]);
  });

  it('emits systemPrompt and model together for an admin override', async () => {
    routeDdb({
      run: { plan: plan() },
      configs: {
        web_research: {
          instructionsOverride: 'Admin rules.',
          defaultModelId: 'model-research',
          defaultMaxTokens: 4000,
        },
      },
    });
    const result = await run('scan');
    if (result.skip) throw new Error('unexpected skip');
    expect(result.taskInput.systemPrompt).toEqual([{ Text: 'Admin rules.' }]);
    expect(result.taskInput.model).toEqual({
      BedrockModelConfig: { ModelId: 'model-research', MaxTokens: 4000 },
    });
    expect(result.taskInput.modelId).toBe('model-research');
    expect(catalogReads()).toEqual([]);
  });
});

describe('PrepareTaskInput dynamic agents', () => {
  it('runs an inline dynamic agent on the dynamic_agent harness', async () => {
    routeDdb({ run: { plan: plan() }, configs: { dynamic_agent: dynamicConfig } });
    const result = await run('prices');
    if (result.skip) throw new Error('unexpected skip');
    expect(result.taskInput.harnessArn).toBe(DYNAMIC_ARN);
    expect(result.taskInput.sessionId).toBe(`${RUN_ID}-prices`);
    expect(result.taskInput.allowedTools).toEqual([]);
    expect(result.taskInput.systemPrompt).toEqual([
      {
        Text: composeDynamicSystemPrompt({
          envelope: 'Envelope rules.',
          name: 'pricing_analyst',
          description: 'Compares competitor pricing.',
          tools: ['tavily_search', 'code_interpreter'],
          prompt: pricingAgent.prompt,
        }),
      },
    ]);
    expect(result.taskInput.model).toEqual({
      BedrockModelConfig: { ModelId: 'model-default', MaxTokens: 8000 },
    });
    expect(result.taskInput.modelId).toBe('model-default');
    expect(catalogReads()).toEqual([]);
  });

  it.each([
    ['admin override', { modelOverride: 'model-admin' }, 'model-task', 'model-def', 'model-admin'],
    ['task override', {}, 'model-task', 'model-def', 'model-task'],
    ['definition model', {}, undefined, 'model-def', 'model-def'],
    ['seeded default', {}, undefined, undefined, 'model-default'],
  ])(
    'model precedence: %s wins',
    async (_label, configExtra, taskModel, defModel, expected) => {
      const base = plan();
      const tasks = base.tasks.map((task) =>
        task.id === 'prices' && taskModel ? { ...task, modelOverride: taskModel } : task,
      );
      const agent = defModel ? { ...pricingAgent, model: defModel } : pricingAgent;
      routeDdb({
        run: { plan: { ...base, tasks, dynamicAgents: [agent] } },
        configs: { dynamic_agent: { ...dynamicConfig, ...configExtra } },
      });
      const result = await run('prices');
      if (result.skip) throw new Error('unexpected skip');
      expect(result.taskInput.model?.BedrockModelConfig.ModelId).toBe(expected);
      expect(result.taskInput.modelId).toBe(expected);
    },
  );

  it('composes a derived agent with the base agent override and the envelope override', async () => {
    const derived = { ...pricingAgent, basedOn: 'web_research', tools: [] };
    routeDdb({
      run: { plan: plan({ dynamicAgents: [derived] }) },
      configs: {
        dynamic_agent: { ...dynamicConfig, instructionsOverride: 'Admin envelope.' },
        web_research: {
          defaultInstructions: 'Deployed research rules.',
          instructionsOverride: 'Admin research rules.',
        },
      },
    });
    const result = await run('prices');
    if (result.skip) throw new Error('unexpected skip');
    expect(result.taskInput.systemPrompt?.[0]?.Text).toBe(
      composeDynamicSystemPrompt({
        envelope: 'Admin envelope.',
        name: 'pricing_analyst',
        description: 'Compares competitor pricing.',
        base: { name: 'web_research', instructions: 'Admin research rules.' },
        tools: [],
        prompt: pricingAgent.prompt,
      }),
    );
  });

  it('composes without the base section when the base agent was never seeded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const derived = { ...pricingAgent, basedOn: 'web_research' };
    routeDdb({
      run: { plan: plan({ dynamicAgents: [derived] }) },
      configs: { dynamic_agent: dynamicConfig },
    });
    const result = await run('prices');
    if (result.skip) throw new Error('unexpected skip');
    expect(result.taskInput.systemPrompt?.[0]?.Text).not.toContain(
      '## Base specialist instructions',
    );
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('resolves an active promoted catalog agent', async () => {
    const tasks = plan().tasks.map((task) =>
      task.id === 'prices' ? { ...task, worker: 'tone_editor' } : task,
    );
    routeDdb({
      run: { plan: plan({ tasks, dynamicAgents: undefined }) },
      configs: { dynamic_agent: dynamicConfig },
      catalog: {
        tone_editor: {
          name: 'tone_editor',
          prompt: 'Edit for tone.',
          model: 'model-catalog',
          status: 'active',
          version: 1,
          source: { workflowId: 'wf-0', agentName: 'tone_editor' },
          promotedAt: '2026-09-01T00:00:00Z',
        },
      },
    });
    const result = await run('prices');
    if (result.skip) throw new Error('unexpected skip');
    expect(result.taskInput.harnessArn).toBe(DYNAMIC_ARN);
    expect(result.taskInput.systemPrompt?.[0]?.Text).toBe(
      composeDynamicSystemPrompt({
        envelope: 'Envelope rules.',
        name: 'tone_editor',
        prompt: 'Edit for tone.',
      }),
    );
    expect(result.taskInput.modelId).toBe('model-catalog');
    expect(catalogReads()).toEqual(['AGENT#tone_editor']);
  });

  it.each([
    ['retired', { name: 'tone_editor', prompt: 'x', status: 'retired' }],
    ['missing', undefined],
  ])('fails a %s catalog agent as an unknown worker', async (_label, row) => {
    const tasks = plan().tasks.map((task) =>
      task.id === 'prices' ? { ...task, worker: 'tone_editor' } : task,
    );
    routeDdb({
      run: { plan: plan({ tasks, dynamicAgents: undefined }) },
      configs: { dynamic_agent: dynamicConfig },
      catalog: { tone_editor: row },
    });
    await expect(run('prices')).rejects.toThrow(
      'No harness registered for worker "tone_editor" (known: web_research, report_generator)',
    );
    const updates = mocks.ddbSend.mock.calls.filter(
      ([command]) => command.constructor.name === 'UpdateCommand',
    );
    expect(updates).toEqual([]);
  });

  it('rejects a composed system prompt over 50,000 chars', async () => {
    routeDdb({
      run: { plan: plan() },
      configs: {
        dynamic_agent: { ...dynamicConfig, defaultInstructions: 'x'.repeat(50_000) },
      },
    });
    await expect(run('prices')).rejects.toThrow(
      /composed system prompt for dynamic agent "pricing_analyst" is \d+ chars \(max 50000\)/,
    );
  });

  it('fails clearly when dynamic_agent was never seeded', async () => {
    routeDdb({ run: { plan: plan() }, configs: {} });
    await expect(run('prices')).rejects.toThrow(
      'dynamic_agent runtime config is not seeded — redeploy the workload',
    );
  });

  it('fails an inline dynamic agent when the feature is off', async () => {
    delete process.env.DYNAMIC_AGENT_HARNESS_ARN;
    routeDdb({ run: { plan: plan() }, configs: { dynamic_agent: dynamicConfig } });
    await expect(run('prices')).rejects.toThrow(
      'dynamic agents are not enabled in this deployment (task "prices" uses dynamic agent "pricing_analyst")',
    );
  });

  it('keeps the unknown-worker error and skips the catalog when the feature is off', async () => {
    delete process.env.DYNAMIC_AGENT_HARNESS_ARN;
    const tasks = plan().tasks.map((task) =>
      task.id === 'prices' ? { ...task, worker: 'tone_editor' } : task,
    );
    routeDdb({ run: { plan: plan({ tasks, dynamicAgents: undefined }) } });
    await expect(run('prices')).rejects.toThrow(
      'No harness registered for worker "tone_editor"',
    );
    expect(catalogReads()).toEqual([]);
  });
});
