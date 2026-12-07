import { describe, expect, it } from 'vitest';
import { mergeToolCalls, toolAdherence, toolCallsLabel, workerToolsList } from './toolCalls';

const calls = [
  { name: 'browser', calls: 5, errors: 1 },
  { name: 'retrieve_context', calls: 3, errors: 0 },
  { name: 'tavily_search', calls: 10, errors: 0 },
];

describe('toolCallsLabel', () => {
  it('lists each tool with its calls and failures', () => {
    expect(toolCallsLabel(calls)).toBe('browser 5 (1 failed), retrieve_context 3, tavily_search 10');
  });
  it('says when nothing was recorded or nothing was called', () => {
    expect(toolCallsLabel(undefined)).toBe('not recorded');
    expect(toolCallsLabel([])).toBe('none');
  });
});

describe('toolAdherence', () => {
  it('flags tools outside the list and exempts retrieve_context', () => {
    expect(toolAdherence(calls, ['tavily_search'])).toEqual({ kind: 'outside', tools: ['browser'] });
    expect(toolAdherence(calls, ['tavily_search', 'browser'])).toEqual({ kind: 'within' });
  });
  it('compares gateway names without their target prefix', () => {
    expect(
      toolAdherence([{ name: 'Target___tavily_search', calls: 1, errors: 0 }], ['tavily_search']),
    ).toEqual({ kind: 'within' });
    expect(
      toolAdherence([{ name: 'tavily_search', calls: 1, errors: 0 }], ['Target___tavily_search']),
    ).toEqual({ kind: 'within' });
  });
  it('treats an empty list as no tools', () => {
    expect(toolAdherence(calls, [])).toEqual({ kind: 'outside', tools: ['browser', 'tavily_search'] });
    expect(toolAdherence([{ name: 'retrieve_context', calls: 2, errors: 0 }], [])).toEqual({
      kind: 'within',
    });
  });
  it('cannot check without a record or a list', () => {
    expect(toolAdherence(undefined, ['tavily_search'])).toEqual({ kind: 'not-checked' });
    expect(toolAdherence(calls, undefined)).toEqual({ kind: 'not-checked' });
  });
  it('is within when nothing was called', () => {
    expect(toolAdherence([], ['tavily_search'])).toEqual({ kind: 'within' });
  });
});

describe('workerToolsList', () => {
  const dynamicAgents = [{ name: 'pricing_analyst', tools: ['tavily_search'] }, { name: 'free_agent' }];
  const catalog = [{ name: 'trend_scout', tools: ['social_search'] }];
  it('uses the run definition for dynamic agents and the catalog row for catalog agents', () => {
    expect(workerToolsList('dynamic', 'pricing_analyst', dynamicAgents, catalog)).toEqual([
      'tavily_search',
    ]);
    expect(workerToolsList('dynamic', 'free_agent', dynamicAgents, catalog)).toBeUndefined();
    expect(workerToolsList('catalog', 'trend_scout', dynamicAgents, catalog)).toEqual([
      'social_search',
    ]);
    expect(workerToolsList('catalog', 'trend_scout', dynamicAgents, undefined)).toBeUndefined();
  });
  it('gives system agents no list', () => {
    expect(workerToolsList('system', 'pricing_analyst', dynamicAgents, catalog)).toBeUndefined();
  });
});

describe('mergeToolCalls', () => {
  it('sums counts per tool across tasks', () => {
    expect(
      mergeToolCalls([
        [{ name: 'tavily_search', calls: 2, errors: 0 }],
        undefined,
        [
          { name: 'tavily_search', calls: 3, errors: 1 },
          { name: 'browser', calls: 1, errors: 0 },
        ],
      ]),
    ).toEqual([
      { name: 'browser', calls: 1, errors: 0 },
      { name: 'tavily_search', calls: 5, errors: 1 },
    ]);
  });
  it('is undefined when no task recorded tool calls', () => {
    expect(mergeToolCalls([undefined, undefined])).toBeUndefined();
    expect(mergeToolCalls([])).toBeUndefined();
  });
});
