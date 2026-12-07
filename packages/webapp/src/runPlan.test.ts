import { describe, expect, it } from 'vitest';
import {
  agentOriginLabel,
  dynamicAgentChangesLabel,
  planSectionDescription,
  plannerAttemptsLabel,
  runPlanLabel,
} from './runPlan';

describe('runPlanLabel', () => {
  it('shows the saved version for a static run', () => {
    expect(runPlanLabel({ planVersion: 3 })).toBe('v3');
    expect(runPlanLabel({ planVersion: 3, replanned: false }, 'short')).toBe('v3');
  });

  it('says a replanned run generated its plan, from which saved version', () => {
    const run = { planVersion: 2, replanned: true, startingPlanVersion: 2 };
    expect(runPlanLabel(run)).toBe('Generated at run time from saved v2');
    expect(runPlanLabel(run, 'short')).toBe('Run time, from v2');
  });

  it('labels an older replanned run without a starting version by the workflow version', () => {
    const run = { planVersion: 1, replanned: true };
    expect(runPlanLabel(run)).toBe('Generated at run time (workflow at v1)');
    expect(runPlanLabel(run, 'short')).toBe('Run time (workflow at v1)');
  });
});

describe('plannerAttemptsLabel', () => {
  it('is hidden for static runs', () => {
    expect(plannerAttemptsLabel({})).toBeUndefined();
    expect(plannerAttemptsLabel({ replanned: false, plannerAttempts: 1 })).toBeUndefined();
  });

  it('shows the count, or that an older run did not record it', () => {
    expect(plannerAttemptsLabel({ replanned: true, plannerAttempts: 2 })).toBe('2');
    expect(plannerAttemptsLabel({ replanned: true })).toBe('not recorded');
  });
});

describe('dynamicAgentChangesLabel', () => {
  it('is hidden when the run did not start from a saved plan', () => {
    expect(dynamicAgentChangesLabel({ dynamicAgentChanges: [] })).toBeUndefined();
  });

  it('says nothing changed when the list is empty', () => {
    expect(dynamicAgentChangesLabel({ startingPlanVersion: 4, dynamicAgentChanges: [] })).toBe(
      'None: kept as saved in v4',
    );
    expect(dynamicAgentChangesLabel({ startingPlanVersion: 4 })).toBe('None: kept as saved in v4');
  });

  it('groups changed, dropped and added agents', () => {
    expect(
      dynamicAgentChangesLabel({
        startingPlanVersion: 1,
        dynamicAgentChanges: [
          { name: 'eu_analyst', change: 'changed', fields: ['prompt', 'tools'] },
          { name: 'scout', change: 'dropped' },
          { name: 'writer', change: 'changed' },
          { name: 'fresh', change: 'added' },
        ],
      }),
    ).toBe('changed eu_analyst (prompt, tools), writer; dropped scout; added fresh');
  });
});

describe('agentOriginLabel', () => {
  const run = {
    startingPlanVersion: 2,
    dynamicAgentChanges: [
      { name: 'eu_analyst', change: 'changed' as const, fields: ['prompt' as const] },
      { name: 'fresh', change: 'added' as const },
    ],
  };

  it('marks kept, changed and added agents', () => {
    expect(agentOriginLabel('kept_agent', run)).toBe('as saved in v2');
    expect(agentOriginLabel('eu_analyst', run)).toBe('changed from saved v2, not reviewed');
    expect(agentOriginLabel('fresh', run)).toBe('new this run, not reviewed');
  });

  it('is undefined for a run that did not start from a saved plan', () => {
    expect(agentOriginLabel('fresh', {})).toBeUndefined();
  });
});

describe('planSectionDescription', () => {
  it('tells replan-each-run owners that the saved plan is each run’s starting point', () => {
    expect(planSectionDescription('replan-each-run')).toContain(
      'Each run replans starting from the latest saved plan',
    );
    expect(planSectionDescription('static')).toBe(
      'Draft with the planner, review and edit, then save. Saving creates a new plan version.',
    );
  });
});
