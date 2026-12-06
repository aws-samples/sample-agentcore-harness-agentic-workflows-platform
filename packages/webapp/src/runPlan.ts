/**
 * Pure helpers that describe which plan a run executed (D-36): a saved
 * version, or a plan the planner wrote at run time starting from one. Kept
 * free of React so they are unit-tested.
 */
import type { DynamicAgentChange, RunDetail, RunSummary, WorkflowSummary } from './api';

type RunPlanFields = Pick<RunSummary, 'planVersion' | 'replanned' | 'startingPlanVersion'>;

/**
 * The plan a run executed. A replanned run's `planVersion` is only the
 * workflow's latest saved version when it started, so it is never shown as
 * the run's plan. `short` fits a table cell.
 */
export function runPlanLabel(run: RunPlanFields, form: 'long' | 'short' = 'long'): string {
  if (!run.replanned) {
    return `v${run.planVersion}`;
  }
  if (run.startingPlanVersion !== undefined) {
    return form === 'short'
      ? `Run time, from v${run.startingPlanVersion}`
      : `Generated at run time from saved v${run.startingPlanVersion}`;
  }
  // Runs from before D-36 (or with no usable saved plan) replanned from the goal.
  return form === 'short'
    ? `Run time (workflow at v${run.planVersion})`
    : `Generated at run time (workflow at v${run.planVersion})`;
}

/** Planner attempts of a run-time replan; undefined for static runs. */
export function plannerAttemptsLabel(
  run: Pick<RunDetail, 'replanned' | 'plannerAttempts'>,
): string | undefined {
  if (!run.replanned) {
    return undefined;
  }
  return run.plannerAttempts === undefined ? 'not recorded' : String(run.plannerAttempts);
}

/**
 * What the replan did to the saved plan's dynamic agents, for the run
 * Overview. Undefined when the run did not start from a saved plan.
 */
export function dynamicAgentChangesLabel(
  run: Pick<RunDetail, 'startingPlanVersion' | 'dynamicAgentChanges'>,
): string | undefined {
  if (run.startingPlanVersion === undefined) {
    return undefined;
  }
  const changes = run.dynamicAgentChanges ?? [];
  if (changes.length === 0) {
    return `None: kept as saved in v${run.startingPlanVersion}`;
  }
  const of = (kind: DynamicAgentChange['change']) => changes.filter((c) => c.change === kind);
  return [
    of('changed').length > 0 &&
      `changed ${of('changed')
        .map((c) => (c.fields?.length ? `${c.name} (${c.fields.join(', ')})` : c.name))
        .join(', ')}`,
    of('dropped').length > 0 && `dropped ${of('dropped').map((c) => c.name).join(', ')}`,
    of('added').length > 0 && `added ${of('added').map((c) => c.name).join(', ')}`,
  ]
    .filter(Boolean)
    .join('; ');
}

/**
 * Where one of a replanned run's dynamic agents came from, relative to the
 * saved plan the replan started from. Undefined when there was none.
 */
export function agentOriginLabel(
  name: string,
  run: Pick<RunDetail, 'startingPlanVersion' | 'dynamicAgentChanges'>,
): string | undefined {
  if (run.startingPlanVersion === undefined) {
    return undefined;
  }
  const change = run.dynamicAgentChanges?.find((c) => c.name === name);
  if (change?.change === 'added') {
    return 'new this run, not reviewed';
  }
  if (change?.change === 'changed') {
    return `changed from saved v${run.startingPlanVersion}, not reviewed`;
  }
  return `as saved in v${run.startingPlanVersion}`;
}

/** Plan container description on the workflow page, by plan mode. */
export function planSectionDescription(planMode: WorkflowSummary['planMode']): string {
  return planMode === 'replan-each-run'
    ? 'Draft with the planner, review and edit, then save. Each run replans starting from the latest saved plan: the planner keeps what still fits and changes only what it must, so your saved edits steer every run.'
    : 'Draft with the planner, review and edit, then save. Saving creates a new plan version.';
}
