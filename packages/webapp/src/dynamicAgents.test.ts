import { describe, expect, it } from 'vitest';
import type { PlanDocument } from '@agentic-platform/plan-schema';
import {
  activeCatalogNames,
  catalogAgentBody,
  dynamicToolOptions,
  isAgentUsed,
  promotionDraft,
  systemWorkerOptions,
  toolGuidanceLabel,
  toolsFieldDescription,
  TOOLS_PLACEHOLDER,
  workerKind,
} from './dynamicAgents';

const plan: Pick<PlanDocument, 'tasks' | 'dynamicAgents'> = {
  dynamicAgents: [
    { name: 'pricing_analyst', prompt: 'Compare prices.', tools: ['tavily_search'] },
    { name: 'web_research', prompt: 'Shadows the system worker.' },
  ],
  tasks: [
    {
      id: 'prices',
      name: 'Prices',
      worker: 'pricing_analyst',
      prompt: 'Compare.',
      dependsOn: [],
      allowedTools: [],
    },
    {
      id: 'news',
      name: 'News',
      worker: 'web_research',
      prompt: 'Find news.',
      dependsOn: [],
      allowedTools: [],
    },
  ],
};

describe('systemWorkerOptions', () => {
  it('excludes every reserved agent name and keeps descriptions', () => {
    const options = systemWorkerOptions([
      { name: 'planner' },
      { name: 'report_chat', description: 'chat' },
      { name: 'dynamic_agent', description: 'shared base' },
      { name: 'web_research', description: 'Searches the web' },
      { name: 'report_generator' },
    ]);
    expect(options).toEqual([
      { label: 'web_research', value: 'web_research', description: 'Searches the web' },
      { label: 'report_generator', value: 'report_generator' },
    ]);
  });
});

describe('activeCatalogNames', () => {
  it('keeps only active rows', () => {
    expect(
      activeCatalogNames([
        { name: 'a', status: 'active' },
        { name: 'b', status: 'retired' },
      ]),
    ).toEqual(['a']);
    expect(activeCatalogNames(undefined)).toEqual([]);
  });
});

describe('workerKind', () => {
  it('resolves inline, then system, then catalog', () => {
    expect(workerKind(plan, 'pricing_analyst', [], ['pricing_analyst'])).toBe('dynamic');
    expect(workerKind(plan, 'web_research', ['web_research'], [])).toBe('dynamic');
    expect(workerKind(plan, 'saved_agent', [], new Set(['saved_agent']))).toBe('catalog');
    expect(workerKind(plan, 'report_generator', ['report_generator'], ['saved_agent'])).toBe(
      'system',
    );
    expect(workerKind(null, 'saved_agent', [], ['saved_agent'])).toBe('catalog');
    expect(workerKind({}, 'web_research', [], [])).toBe('system');
    // A system worker that later takes a catalog name runs as the system worker.
    expect(workerKind({}, 'web_research', ['web_research'], ['web_research'])).toBe('system');
  });
});

describe('isAgentUsed', () => {
  it('is true only when a task runs on the agent', () => {
    expect(isAgentUsed(plan, 'pricing_analyst')).toBe(true);
    expect(isAgentUsed(plan, 'unused_agent')).toBe(false);
  });
});

describe('toolGuidanceLabel', () => {
  it('distinguishes absent, empty, and listed tools', () => {
    expect(toolGuidanceLabel(undefined)).toBe('no tool guidance');
    expect(toolGuidanceLabel([])).toBe('no tools');
    expect(toolGuidanceLabel(['browser', 'code_interpreter'])).toBe('browser, code_interpreter');
  });
});

describe('dynamicToolOptions', () => {
  it('lists available tools and keeps stale selections visible', () => {
    expect(dynamicToolOptions(['tavily_search', 'browser'], ['browser', 'old_tool'])).toEqual([
      { label: 'tavily_search', value: 'tavily_search' },
      { label: 'browser', value: 'browser' },
      { label: 'old_tool (not available to dynamic agents)', value: 'old_tool' },
    ]);
  });
});

describe('promotionDraft', () => {
  it('carries the source and the definition fields', () => {
    expect(
      promotionDraft(
        {
          name: 'pricing_analyst',
          description: 'Compares prices',
          basedOn: 'web_research',
          model: ' model-a ',
          tools: ['tavily_search'],
          prompt: 'Compare prices.',
        },
        { workflowId: 'wf-1', agentName: 'pricing_analyst', planVersion: 3 },
      ),
    ).toEqual({
      prompt: 'Compare prices.',
      description: 'Compares prices',
      basedOn: 'web_research',
      model: 'model-a',
      tools: ['tavily_search'],
      source: { workflowId: 'wf-1', agentName: 'pricing_analyst', planVersion: 3 },
    });
  });

  it('omits undefined and blank fields but keeps an empty tools list', () => {
    const draft = promotionDraft(
      { name: 'writer', prompt: 'Write.', description: '  ', tools: [] },
      { workflowId: 'wf-1', agentName: 'writer', runId: 'run-9' },
    );
    expect(draft).toEqual({
      prompt: 'Write.',
      tools: [],
      source: { workflowId: 'wf-1', agentName: 'writer', runId: 'run-9' },
    });
    expect(Object.keys(draft)).not.toContain('basedOn');
    expect(Object.keys(draft.source ?? {})).not.toContain('planVersion');
  });

  it('omits tools when the definition gives no tool guidance', () => {
    expect(catalogAgentBody({ prompt: 'Write.' })).toEqual({ prompt: 'Write.' });
  });
});

describe('tools field text', () => {
  it('uses a neutral placeholder that never describes the selection', () => {
    expect(TOOLS_PLACEHOLDER).toBe('Choose tools');
  });

  it('puts what the current list means in the description', () => {
    expect(toolsFieldDescription(['tavily_search'])).toBe(
      'Guidance for the agent; the harness can reach every tool. Leave it empty for an agent that works from its inputs only.',
    );
    expect(toolsFieldDescription([])).toContain('None chosen: the agent works from its inputs only.');
    expect(toolsFieldDescription(undefined)).toContain(
      'None chosen yet: the agent gets no tool guidance and picks its own tools.',
    );
  });
});
