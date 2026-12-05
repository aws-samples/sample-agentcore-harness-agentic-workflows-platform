import { useEffect, useState } from 'react';
import type { PlanDocument } from '@agentic-platform/plan-schema';
import { parsePlanDocument } from '@agentic-platform/plan-schema';
import Alert from '@cloudscape-design/components/alert';
import Badge from '@cloudscape-design/components/badge';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import ExpandableSection from '@cloudscape-design/components/expandable-section';
import FormField from '@cloudscape-design/components/form-field';
import Header from '@cloudscape-design/components/header';
import Input from '@cloudscape-design/components/input';
import Multiselect from '@cloudscape-design/components/multiselect';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Textarea from '@cloudscape-design/components/textarea';
import {
  api,
  type AgentConfig,
  type CatalogAgent,
  type CatalogModelEntry,
  type DynamicAgent,
} from '../api';
import {
  activeCatalogNames,
  dynamicToolOptions,
  isAgentUsed,
  systemWorkerOptions,
  toolGuidanceLabel,
  workerKind,
  type WorkerOption,
} from '../dynamicAgents';

interface PlanEditorProps {
  initial: PlanDocument;
  onSave: (plan: PlanDocument) => Promise<void>;
  onCancel?: () => void;
}

const WORKER_DEFAULT = '';

/**
 * Review/edit a draft plan before saving. Editable per task: prompt, worker
 * (dropdown from the deployed agent configs; switching re-scopes allowed
 * tools), allowed tools (multiselect of the worker's gateway tools), and
 * per-task model (D-18, from the org's model catalog). The report worker is
 * likewise selectable (system workers only). Dynamic agents the planner
 * defined (D-34) are editable above the tasks: description, prompt, model,
 * and an advisory tools list; an agent no task uses can be removed. Tasks
 * on a dynamic or catalog agent take their tools from its definition.
 * Structure (ids, dependencies) stays read-only in v1.
 * Client-side validation reuses the shared schema so the save button can't
 * submit an invalid plan; workers, tools, and model ids are additionally
 * validated server-side against the deployed catalogs.
 */
export default function PlanEditor({ initial, onSave, onCancel }: PlanEditorProps) {
  const [plan, setPlan] = useState<PlanDocument>(initial);
  const [issues, setIssues] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [modelCatalog, setModelCatalog] = useState<CatalogModelEntry[]>([]);
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [dynamicTools, setDynamicTools] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<CatalogAgent[]>([]);

  useEffect(() => {
    // Effective catalog (org override ?? deployed); no catalog → no selector.
    // Agent configs drive the worker dropdown and per-worker tool options.
    api
      .getSettings()
      .then((settings) => {
        setModelCatalog(settings.org.modelCatalog ?? settings.deployedModelCatalog ?? []);
        setAgents(settings.agents);
        setDynamicTools(settings.dynamicAgentTools ?? []);
        setCatalog(settings.dynamicAgentCatalog ?? []);
      })
      .catch(() => {
        setModelCatalog([]);
        setAgents([]);
        setDynamicTools([]);
        setCatalog([]);
      });
  }, []);

  /** System workers: every agent config except the reserved agents. */
  const workerOptions = systemWorkerOptions(agents);
  const systemNames = workerOptions.map((option) => option.value);
  const catalogNames = activeCatalogNames(catalog);
  const activeCatalog = catalog.filter((row) => row.status === 'active');
  const dynamicAgents = plan.dynamicAgents ?? [];
  /**
   * Catalog rows a task can actually reach: an inline definition or a system
   * worker with the same name wins at run time, so those rows are not offered.
   */
  const reachableCatalog = activeCatalog.filter(
    (row) =>
      !dynamicAgents.some((agent) => agent.name === row.name) &&
      !systemNames.includes(row.name),
  );
  const toOption = (agent: { name: string; description?: string }): WorkerOption => ({
    label: agent.name,
    value: agent.name,
    ...(agent.description ? { description: agent.description } : {}),
  });
  /** Task workers: system agents, then catalog and this plan's dynamic agents. */
  const taskWorkerGroups = [
    { label: 'System agents', options: workerOptions },
    { label: 'Catalog (dynamic)', options: reachableCatalog.map(toOption) },
    { label: 'This plan (dynamic)', options: dynamicAgents.map(toOption) },
  ].filter((group) => group.options.length > 0);
  const taskWorkerOptions = taskWorkerGroups.flatMap((group) => group.options);

  /** The definition's tools for a dynamic or catalog worker. */
  function definitionTools(workerName: string): string[] | undefined {
    return (
      dynamicAgents.find((agent) => agent.name === workerName) ??
      activeCatalog.find((row) => row.name === workerName)
    )?.tools;
  }

  /**
   * Gateway tools a task's allowedTools may name for a worker. The
   * 'browser'/'code_interpreter' capability markers are excluded: they are
   * worker-level capabilities, not per-task grantable names — plan
   * validation (WORKER_CATALOG) rejects them in allowedTools.
   */
  function gatewayToolsFor(workerName: string): string[] {
    const agent = agents.find((entry) => entry.name === workerName);
    return (agent?.defaultTools ?? []).filter(
      (tool) => tool !== 'browser' && tool !== 'code_interpreter',
    );
  }

  function modelOptions(
    current: string | null | undefined,
    fallback = { label: 'Worker default', description: "Use the worker agent's configured model." },
  ) {
    const options = [
      {
        label: fallback.label,
        value: WORKER_DEFAULT,
        description: fallback.description,
      },
      ...modelCatalog.map((model) => ({
        label: model.modelId,
        value: model.modelId,
        ...(model.description ? { description: model.description } : {}),
      })),
    ];
    if (current && !modelCatalog.some((model) => model.modelId === current)) {
      // Preserve a stale override visibly instead of silently dropping it;
      // the server rejects it on save unless the catalog re-includes it.
      options.push({
        label: `${current} (not in current catalog)`,
        value: current,
      });
    }
    return options;
  }

  function updateTask(index: number, patch: Partial<PlanDocument['tasks'][number]>) {
    setPlan((current) => ({
      ...current,
      tasks: current.tasks.map((task, i) => (i === index ? { ...task, ...patch } : task)),
    }));
  }

  function updateDynamicAgent(index: number, patch: Partial<DynamicAgent>) {
    setPlan((current) => ({
      ...current,
      dynamicAgents: (current.dynamicAgents ?? []).map((agent, i) =>
        i === index ? { ...agent, ...patch } : agent,
      ),
    }));
  }

  function removeDynamicAgent(index: number) {
    setPlan((current) => {
      const remaining = (current.dynamicAgents ?? []).filter((_, i) => i !== index);
      const { dynamicAgents: _removed, ...rest } = current;
      return remaining.length > 0 ? { ...rest, dynamicAgents: remaining } : rest;
    });
  }

  async function save() {
    const validated = parsePlanDocument(plan);
    if (!validated.ok) {
      setIssues(validated.issues);
      return;
    }
    setIssues([]);
    setBusy(true);
    try {
      await onSave(validated.plan);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SpaceBetween size="m">
      <Alert type="info">
        Review the draft before saving. Independent tasks run in parallel; dependent tasks receive
        their dependencies&rsquo; outputs. The report step assembles everything at the end.
      </Alert>
      {dynamicAgents.length > 0 && (
        <SpaceBetween size="s">
          <Header
            variant="h3"
            description="Specialists the planner defined for this plan. They run on the shared dynamic_agent harness with their own prompt and model."
          >
            Dynamic agents
          </Header>
          {dynamicAgents.map((agent, index) => {
            const used = isAgentUsed(plan, agent.name);
            return (
              <ExpandableSection
                key={agent.name}
                headerText={agent.name}
                headerDescription={agent.description}
                headerActions={
                  <SpaceBetween direction="horizontal" size="xs">
                    <Badge color="blue">dynamic</Badge>
                    {agent.basedOn && <Badge>derived from {agent.basedOn}</Badge>}
                  </SpaceBetween>
                }
              >
                <SpaceBetween size="m">
                  <FormField label="Name" description="Tasks refer to the agent by this name.">
                    <Input value={agent.name} readOnly />
                  </FormField>
                  <FormField label="Description" stretch>
                    <Input
                      value={agent.description ?? ''}
                      onChange={({ detail }) =>
                        updateDynamicAgent(index, {
                          description: detail.value === '' ? undefined : detail.value,
                        })
                      }
                    />
                  </FormField>
                  <FormField
                    label="Prompt"
                    description={
                      agent.basedOn
                        ? `Specialises ${agent.basedOn}: composed after its instructions.`
                        : undefined
                    }
                    stretch
                  >
                    <Textarea
                      rows={6}
                      value={agent.prompt}
                      onChange={({ detail }) => updateDynamicAgent(index, { prompt: detail.value })}
                    />
                  </FormField>
                  {modelCatalog.length > 0 && (
                    <FormField label="Model">
                      <Select
                        selectedOption={
                          modelOptions(agent.model, {
                            label: 'Dynamic agent default',
                            description: "Use the dynamic_agent harness's configured model.",
                          }).find((option) => option.value === (agent.model ?? WORKER_DEFAULT)) ??
                          null
                        }
                        onChange={({ detail }) =>
                          updateDynamicAgent(index, {
                            model: detail.selectedOption.value || undefined,
                          })
                        }
                        options={modelOptions(agent.model, {
                          label: 'Dynamic agent default',
                          description: "Use the dynamic_agent harness's configured model.",
                        })}
                      />
                    </FormField>
                  )}
                  <FormField
                    label="Tools"
                    description="Guidance for the agent; the harness can reach every tool."
                    stretch
                  >
                    <Multiselect
                      selectedOptions={(agent.tools ?? []).map((tool) => ({
                        label: tool,
                        value: tool,
                      }))}
                      onChange={({ detail }) =>
                        updateDynamicAgent(index, {
                          tools: detail.selectedOptions
                            .map((option) => option.value)
                            .filter((value): value is string => Boolean(value)),
                        })
                      }
                      options={dynamicToolOptions(dynamicTools, agent.tools)}
                      placeholder={
                        agent.tools === undefined
                          ? 'No tool guidance — the agent picks its tools'
                          : 'No tools — the agent works from its inputs'
                      }
                    />
                  </FormField>
                  <Box>
                    <Button
                      disabled={used}
                      disabledReason="A task uses this agent. Move those tasks to another worker first."
                      onClick={() => removeDynamicAgent(index)}
                    >
                      Remove
                    </Button>
                  </Box>
                </SpaceBetween>
              </ExpandableSection>
            );
          })}
          <Header variant="h3">Tasks</Header>
        </SpaceBetween>
      )}
      {plan.tasks.map((task, index) => {
        const kind = workerKind(plan, task.worker, systemNames, catalogNames);
        return (
          <ExpandableSection
            key={task.id}
            defaultExpanded={index === 0}
            headerText={task.name}
            headerDescription={`worker: ${task.worker}${kind === 'system' ? '' : ` (${kind})`}${
              task.dependsOn.length > 0 ? ` · after: ${task.dependsOn.join(', ')}` : ''
            }`}
          >
            <SpaceBetween size="m">
              <FormField label="Prompt" stretch>
                <Textarea
                  rows={5}
                  value={task.prompt}
                  onChange={({ detail }) => updateTask(index, { prompt: detail.value })}
                />
              </FormField>
              {taskWorkerOptions.length > 0 && (
                <FormField
                  label="Worker"
                  description="Which specialist runs this step. Changing it re-scopes the allowed tools; make sure the prompt fits the new worker's capabilities."
                >
                  <Select
                    selectedOption={
                      taskWorkerOptions.find((option) => option.value === task.worker) ?? {
                        label: `${task.worker} (not in current catalog)`,
                        value: task.worker,
                      }
                    }
                    onChange={({ detail }) => {
                      const worker = detail.selectedOption.value ?? task.worker;
                      const valid = gatewayToolsFor(worker);
                      updateTask(index, {
                        worker,
                        // Dynamic and catalog agents take tools from their
                        // definition; otherwise keep only the new worker's tools.
                        allowedTools:
                          workerKind(plan, worker, systemNames, catalogNames) === 'system'
                            ? task.allowedTools.filter((tool) => valid.includes(tool))
                            : [],
                      });
                    }}
                    options={taskWorkerGroups}
                  />
                </FormField>
              )}
              {kind !== 'system' ? (
                <FormField label="Allowed tools">
                  <Box color="text-body-secondary">
                    Tools come from the agent definition (
                    {toolGuidanceLabel(definitionTools(task.worker))}).
                  </Box>
                </FormField>
              ) : (
                <FormField
                  label="Allowed tools"
                  description="Narrows this worker's gateway-tool grant for this step (validated on save). Browser/code-interpreter are worker-level capabilities and always available to workers that have them."
                  stretch
                >
                  <Multiselect
                    selectedOptions={task.allowedTools.map((tool) => ({
                      label: tool,
                      value: tool,
                    }))}
                    onChange={({ detail }) =>
                      updateTask(index, {
                        allowedTools: detail.selectedOptions
                          .map((option) => option.value)
                          .filter((value): value is string => Boolean(value)),
                      })
                    }
                    options={[
                      ...gatewayToolsFor(task.worker).map((tool) => ({
                        label: tool,
                        value: tool,
                      })),
                      // Preserve selections the current catalog no longer offers
                      // (visible + removable, rejected server-side on save).
                      ...task.allowedTools
                        .filter((tool) => !gatewayToolsFor(task.worker).includes(tool))
                        .map((tool) => ({
                          label: `${tool} (not offered by ${task.worker})`,
                          value: tool,
                        })),
                    ]}
                    placeholder="No tool narrowing — worker uses its full grant"
                  />
                </FormField>
              )}
              {modelCatalog.length > 0 && (
                <FormField
                  label="Model"
                  description="Which Bedrock model runs this task. Pick a stronger model for deep synthesis, a lighter one for simple lookups."
                >
                  <Select
                    selectedOption={
                      modelOptions(task.modelOverride).find(
                        (option) => option.value === (task.modelOverride ?? WORKER_DEFAULT),
                      ) ?? null
                    }
                    onChange={({ detail }) =>
                      updateTask(index, {
                        modelOverride: detail.selectedOption.value || undefined,
                      })
                    }
                    options={modelOptions(task.modelOverride)}
                  />
                </FormField>
              )}
            </SpaceBetween>
          </ExpandableSection>
        );
      })}
      <ExpandableSection headerText="Report" headerDescription={`worker: ${plan.report.worker}`}>
        <SpaceBetween size="m">
          {workerOptions.length > 0 && (
            <FormField
              label="Report worker"
              description="Which agent assembles the final deliverable from all task outputs."
            >
              <Select
                selectedOption={
                  workerOptions.find((option) => option.value === plan.report.worker) ?? {
                    label: `${plan.report.worker} (not in current catalog)`,
                    value: plan.report.worker,
                  }
                }
                onChange={({ detail }) =>
                  setPlan((current) => ({
                    ...current,
                    report: {
                      ...current.report,
                      worker: detail.selectedOption.value ?? current.report.worker,
                    },
                  }))
                }
                options={workerOptions}
              />
            </FormField>
          )}
          <FormField label="Report instructions" stretch>
            <Textarea
              rows={5}
              value={plan.report.instructions}
              onChange={({ detail }) =>
                setPlan((current) => ({
                  ...current,
                  report: { ...current.report, instructions: detail.value },
                }))
              }
            />
          </FormField>
        </SpaceBetween>
      </ExpandableSection>
      {issues.length > 0 && (
        <Alert type="error" header="The plan failed validation">
          {issues.map((issue) => (
            <div key={issue}>{issue}</div>
          ))}
        </Alert>
      )}
      <SpaceBetween direction="horizontal" size="xs">
        <Button variant="primary" onClick={() => void save()} loading={busy}>
          Save plan
        </Button>
        {onCancel && (
          <Button onClick={onCancel} disabled={busy}>
            Discard
          </Button>
        )}
      </SpaceBetween>
    </SpaceBetween>
  );
}
