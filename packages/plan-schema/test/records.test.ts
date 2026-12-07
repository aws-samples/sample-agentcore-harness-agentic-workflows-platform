import { describe, expect, it } from 'vitest';
import {
  AgentConfigRecordSchema,
  CatalogAgentRecordSchema,
  OrgSettingsRecordSchema,
  normalizeToolName,
  RunRecordSchema,
  tableKeys,
  TaskRecordSchema,
} from '../src/records';

describe('AgentConfigRecordSchema', () => {
  const valid = {
    name: 'web_research',
    defaultInstructions: 'You are a researcher.',
    defaultModelId: 'profile/sonnet',
  };

  it('parses a seeded record without an override', () => {
    const parsed = AgentConfigRecordSchema.parse(valid);
    expect(parsed.instructionsOverride).toBeUndefined();
  });

  it('accepts an admin instructions override with audit fields', () => {
    const parsed = AgentConfigRecordSchema.parse({
      ...valid,
      instructionsOverride: 'You are a customized researcher.',
      updatedAt: '2026-08-28T00:00:00Z',
      updatedBy: 'admin-user',
    });
    expect(parsed.instructionsOverride).toContain('customized');
  });

  it('rejects an empty override (clear by removing the field instead)', () => {
    expect(
      AgentConfigRecordSchema.safeParse({ ...valid, instructionsOverride: '' })
        .success,
    ).toBe(false);
  });
});

describe('OrgSettingsRecordSchema', () => {
  it('accepts a model catalog override', () => {
    const parsed = OrgSettingsRecordSchema.parse({
      modelCatalog: [
        { modelId: 'profile/haiku', description: 'fast' },
        { modelId: 'profile/opus' },
      ],
    });
    expect(parsed.modelCatalog).toHaveLength(2);
  });

  it('accepts an empty record (all defaults)', () => {
    expect(OrgSettingsRecordSchema.parse({})).toEqual({});
  });

  it('rejects a catalog beyond 16 entries', () => {
    const oversized = Array.from({ length: 17 }, (_, i) => ({
      modelId: `model-${i}`,
    }));
    expect(
      OrgSettingsRecordSchema.safeParse({ modelCatalog: oversized }).success,
    ).toBe(false);
  });
});

describe('config table keys', () => {
  it('places agent configs and org settings in the CONFIG partition', () => {
    expect(tableKeys.agentConfig('planner')).toEqual({
      pk: 'CONFIG',
      sk: 'AGENT#planner',
    });
    expect(tableKeys.orgSettings()).toEqual({ pk: 'CONFIG', sk: 'ORG' });
  });
});

describe('failure policy fields (D-20)', async () => {
  const { WorkflowRecordSchema, FailurePolicySchema } = await import('../src/records');

  it('defaults to contain with 3 max attempts', () => {
    const parsed = WorkflowRecordSchema.parse({
      workflowId: 'wf',
      name: 'n',
      goal: 'g',
      latestVersion: 0,
      createdAt: '2026-08-28T00:00:00Z',
    });
    expect(parsed.failurePolicy).toBe('contain');
    expect(parsed.maxAttempts).toBe(3);
  });

  it('accepts the three policies and caps attempts at 3', () => {
    for (const policy of ['contain', 'fail-fast', 'retry-run']) {
      expect(FailurePolicySchema.parse(policy)).toBe(policy);
    }
    expect(
      WorkflowRecordSchema.safeParse({
        workflowId: 'wf',
        name: 'n',
        goal: 'g',
        latestVersion: 0,
        createdAt: 'x',
        maxAttempts: 4,
      }).success,
    ).toBe(false);
  });
});

describe('CatalogAgentRecordSchema', () => {
  const row = {
    name: 'pricing_analyst',
    description: 'Compares retail prices.',
    basedOn: 'web_research',
    model: 'profile/haiku',
    tools: ['tavily_search', 'code_interpreter'],
    prompt: 'Analyse prices.',
    status: 'active',
    version: 2,
    source: { workflowId: 'wf-1', planVersion: 3, agentName: 'pricing_analyst' },
    promotedAt: '2026-08-28T00:00:00Z',
    promotedBy: 'admin-user',
    updatedAt: '2026-08-29T00:00:00Z',
    updatedBy: 'admin-user',
  };

  it('accepts a full catalog row', () => {
    expect(CatalogAgentRecordSchema.parse(row)).toEqual(row);
  });

  it('rejects an unknown status', () => {
    expect(CatalogAgentRecordSchema.safeParse({ ...row, status: 'draft' }).success).toBe(false);
  });

  it('rejects a row without its source', () => {
    const { source: _source, ...withoutSource } = row;
    expect(CatalogAgentRecordSchema.safeParse(withoutSource).success).toBe(false);
  });

  it('keys catalog agents in the AGENT_CATALOG partition', () => {
    expect(tableKeys.catalogAgent('x')).toEqual({ pk: 'AGENT_CATALOG', sk: 'AGENT#x' });
  });
});

describe('RunRecordSchema replan fields (D-36)', () => {
  const base = {
    runId: 'r1',
    workflowId: 'wf',
    planVersion: 2,
    status: 'succeeded',
    trigger: 'manual',
    startedAt: '2026-12-07T00:00:00Z',
  };
  it('still parses a run recorded before D-36', () => {
    expect(RunRecordSchema.safeParse(base).success).toBe(true);
    expect(RunRecordSchema.safeParse({ ...base, replanned: true }).success).toBe(true);
  });
  it('parses the starting version, planner attempts and dynamic agent changes', () => {
    const parsed = RunRecordSchema.parse({
      ...base,
      replanned: true,
      startingPlanVersion: 2,
      plannerAttempts: 2,
      dynamicAgentChanges: [
        { name: 'eu_analyst', change: 'changed', fields: ['prompt'] },
        { name: 'scout', change: 'dropped' },
      ],
    });
    expect(parsed.plannerAttempts).toBe(2);
    expect(parsed.dynamicAgentChanges).toHaveLength(2);
  });
  it('rejects an unknown change kind or field', () => {
    expect(
      RunRecordSchema.safeParse({
        ...base,
        dynamicAgentChanges: [{ name: 'a', change: 'kept' }],
      }).success,
    ).toBe(false);
    expect(
      RunRecordSchema.safeParse({
        ...base,
        dynamicAgentChanges: [{ name: 'a', change: 'changed', fields: ['name'] }],
      }).success,
    ).toBe(false);
  });
});

describe('TaskRecordSchema tool calls (D-37)', () => {
  const legacy = { runId: 'r', taskId: 't', status: 'succeeded' };
  it('loads a record written before tool calls were recorded', () => {
    expect(TaskRecordSchema.parse(legacy).toolCalls).toBeUndefined();
  });
  it('accepts tool call counts', () => {
    const parsed = TaskRecordSchema.parse({
      ...legacy,
      toolCalls: [{ name: 'tavily_search', calls: 3, errors: 1 }],
    });
    expect(parsed.toolCalls).toEqual([{ name: 'tavily_search', calls: 3, errors: 1 }]);
  });
  it('strips the gateway target prefix from tool names', () => {
    expect(normalizeToolName('MarketingWorkflowTavilyMcpTargetB493B02D___tavily_search')).toBe(
      'tavily_search',
    );
    expect(normalizeToolName('a___b___c')).toBe('c');
    expect(normalizeToolName('browser')).toBe('browser');
  });
});
