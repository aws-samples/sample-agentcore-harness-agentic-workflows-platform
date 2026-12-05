import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildPlannerUserMessage,
  derivePlanDraftProgress,
} from '../handlers-src/lib/planner-client';
import { temporalGroundingBlock } from '../handlers-src/lib/prompt-context';
import type { DynamicPlanningContext } from '../handlers-src/lib/runtime-config';

const workers = [
  {
    name: 'web_research',
    description: 'Researches the open web.',
    tools: ['tavily_search', 'news_search'],
  },
  { name: 'report_generator', description: 'Writes the brief.' },
];
const models = [
  { modelId: 'model-light', description: 'simple lookups' },
  { modelId: 'model-strong' },
];
const dynamic: DynamicPlanningContext = {
  tools: ['tavily_search', 'tavily_extract', 'browser', 'code_interpreter'],
  promoted: [
    {
      name: 'pricing_analyst',
      description: 'Compares competitor pricing.',
      tools: ['tavily_search', 'code_interpreter'],
      kind: 'promoted',
      source: { workflowId: 'wf-1' },
    },
    {
      name: 'tone_editor',
      kind: 'promoted',
      source: { workflowId: 'wf-2' },
    },
    {
      name: 'fact_checker',
      tools: [],
      kind: 'promoted',
      source: { workflowId: 'wf-1' },
    },
  ],
  maxAgents: 25,
};

describe('buildPlannerUserMessage', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-01T10:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is unchanged without the dynamic argument', () => {
    const expected = [
      `# Research goal`,
      'Map the market.',
      `# Context`,
      `${temporalGroundingBlock()} Use this date for your own planning decisions only. Do NOT write it (or any absolute date) into task prompts — the plan may be saved and executed on a later date, and each worker receives the actual execution date in its own request context at run time. Phrase recency in task prompts relative to "today" (e.g. "the last 3 months"), never as fixed dates.`,
      `# Available workers`,
      [
        '- web_research (tools: tavily_search, news_search): Researches the open web.',
        '- report_generator: Writes the brief.',
      ].join('\n'),
      `# Available models`,
      [
        '- model-light: simple lookups\n- model-strong',
        `Set each task's "modelOverride" to the id that matches the task's complexity — a lighter model for simple extraction or lookups, a stronger one for deep synthesis. Use ONLY ids from this list; omit "modelOverride" to accept the worker's default model.`,
      ].join('\n\n'),
      `Produce the plan now. Return ONLY the JSON plan document — no prose, no code fences.`,
    ].join('\n\n');
    const message = buildPlannerUserMessage('Map the market.', workers, models);
    expect(message).toBe(expected);
    expect(message).not.toContain('# Dynamic agents');
    expect(buildPlannerUserMessage('Map the market.', workers, models, undefined)).toBe(
      expected,
    );
  });

  it('lists promoted agents and the dynamic agents contract when enabled', () => {
    const message = buildPlannerUserMessage('Map the market.', workers, models, dynamic);
    expect(message).toContain(
      '- report_generator: Writes the brief.\n' +
        '- pricing_analyst (reusable dynamic agent; tools: tavily_search, code_interpreter): Compares competitor pricing.\n' +
        '- tone_editor (reusable dynamic agent; tools: none listed)',
    );
    expect(message).toContain(
      '- fact_checker (reusable dynamic agent; tools: none (works from its inputs))',
    );
    expect(message).toContain('# Dynamic agents');
    expect(message).toContain(
      'tavily_search, tavily_extract, browser, code_interpreter',
    );
    expect(message).toContain('"browser" reads and navigates web pages');
    expect(message).toContain('"code_interpreter" runs Python');
    expect(message).toContain('At most 25 dynamic agents per plan');
    expect(message).toContain('"basedOn"');
    expect(message).toContain('placed BEFORE "tasks"');
    // Section order: models, then dynamic agents, then the final instruction.
    const modelsAt = message.indexOf('# Available models');
    const dynamicAt = message.indexOf('# Dynamic agents');
    const produceAt = message.indexOf('Produce the plan now.');
    expect(modelsAt).toBeGreaterThan(0);
    expect(dynamicAt).toBeGreaterThan(modelsAt);
    expect(produceAt).toBeGreaterThan(dynamicAt);
  });

  it('tells the planner to use no tools when the dynamic tool set is empty', () => {
    const message = buildPlannerUserMessage('Map the market.', workers, undefined, {
      ...dynamic,
      tools: [],
    });
    expect(message).toContain(
      'No tools are available to dynamic agents; use "tools": [].',
    );
    expect(message).not.toContain('"browser" reads');
  });
});

describe('derivePlanDraftProgress with dynamic agents', () => {
  const agents =
    '"dynamicAgents":[{"name":"pricing_analyst","prompt":"Compare prices."},{"name":"tone_editor","prompt":"Edit."}]';
  const tasks =
    '"tasks":[{"id":"a","name":"Scan competitors","worker":"pricing_analyst"},{"id":"b","name":"Polish copy","worker":"tone_editor"}]';
  const report = '"report":{"worker":"report_generator"}';

  it('ignores dynamic agent names placed before tasks', () => {
    const progress = derivePlanDraftProgress(`{${agents},${tasks}`, 1);
    expect(progress.taskNames).toEqual(['Scan competitors', 'Polish copy']);
    expect(progress.phase).toBe('drafting');
  });

  it('ignores dynamic agent names placed between tasks and report', () => {
    const drafting = derivePlanDraftProgress(`{${tasks},${agents}`, 1);
    expect(drafting.taskNames).toEqual(['Scan competitors', 'Polish copy']);
    expect(drafting.phase).toBe('drafting');
    const done = derivePlanDraftProgress(`{${tasks},${agents},${report}}`, 1);
    expect(done.taskNames).toEqual(['Scan competitors', 'Polish copy']);
    expect(done.phase).toBe('finalizing');
  });

  it('keeps finalizing after report when agents come first', () => {
    const progress = derivePlanDraftProgress(`{${agents},${tasks},${report}}`, 1);
    expect(progress.taskNames).toEqual(['Scan competitors', 'Polish copy']);
    expect(progress.phase).toBe('finalizing');
  });
});
