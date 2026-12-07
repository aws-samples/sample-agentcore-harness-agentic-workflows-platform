/**
 * Promote a plan's dynamic agent into the reusable catalog, or edit a
 * catalog agent (D-34). Promoted agents are DynamoDB rows, not deployed
 * harnesses, so saving takes effect from the next plan draft or run.
 * Validation (name clashes, tools, models, provenance) is server-side; its
 * error text is shown inline. Promoting from a run also shows the tools the
 * agent's tasks called there, against the tools list it ran with (D-37).
 */
import { useEffect, useState } from 'react';
import { DYNAMIC_AGENT_NAME_PATTERN } from '@agentic-platform/plan-schema';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Modal from '@cloudscape-design/components/modal';
import Multiselect from '@cloudscape-design/components/multiselect';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Textarea from '@cloudscape-design/components/textarea';
import {
  api,
  ApiError,
  type CatalogAgent,
  type CatalogModelEntry,
  type DynamicAgent,
  type ToolCallCount,
} from '../api';
import ToolCallsSummary from './ToolCallsSummary';
import {
  catalogAgentBody,
  dynamicToolOptions,
  promotionDraft,
  toolsFieldDescription,
  TOOLS_PLACEHOLDER,
  type CatalogAgentSource,
  type WorkerOption,
} from '../dynamicAgents';

interface PromoteDynamicAgentModalProps {
  visible: boolean;
  /** The definition to start from (a plan's agent, or the catalog row when editing). */
  agent: DynamicAgent;
  /** Required to promote; ignored when editing `existing`. */
  source?: CatalogAgentSource;
  modelCatalog: CatalogModelEntry[];
  /** Tools available to dynamic agents (GET /settings dynamicAgentTools). */
  tools: string[];
  systemWorkers: WorkerOption[];
  /** Promoting from a run: the tasks that used the agent and their tool calls. */
  runToolCalls?: { taskIds: string[]; toolCalls: ToolCallCount[] | undefined };
  onDismiss: () => void;
  onPromoted: (agent: CatalogAgent) => void;
  /** Edit mode: the catalog row being edited. */
  existing?: CatalogAgent;
}

const NONE = '';

export default function PromoteDynamicAgentModal({
  visible,
  agent,
  source,
  modelCatalog,
  tools,
  systemWorkers,
  runToolCalls,
  onDismiss,
  onPromoted,
  existing,
}: PromoteDynamicAgentModalProps) {
  const [name, setName] = useState(agent.name);
  const [description, setDescription] = useState(agent.description ?? '');
  const [prompt, setPrompt] = useState(agent.prompt);
  const [basedOn, setBasedOn] = useState(agent.basedOn ?? NONE);
  const [model, setModel] = useState(agent.model ?? NONE);
  const [selectedTools, setSelectedTools] = useState<string[] | undefined>(agent.tools);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; issues?: string[] } | null>(null);

  // Start from the given definition each time the modal opens. Keyed on
  // `visible` only, so a parent re-render (polling) cannot wipe edits.
  useEffect(() => {
    if (!visible) return;
    setName(agent.name);
    setDescription(agent.description ?? '');
    setPrompt(agent.prompt);
    setBasedOn(agent.basedOn ?? NONE);
    setModel(agent.model ?? NONE);
    setSelectedTools(agent.tools);
    setError(null);
  }, [visible]);

  const editing = existing !== undefined;
  const nameError = DYNAMIC_AGENT_NAME_PATTERN.test(name)
    ? undefined
    : 'Lowercase letter first, then lowercase letters, digits or underscores (at most 40 characters).';

  const basedOnOptions: WorkerOption[] = [
    { label: 'None (a new agent)', value: NONE },
    ...systemWorkers,
    ...(basedOn && !systemWorkers.some((option) => option.value === basedOn)
      ? [{ label: `${basedOn} (not a system worker)`, value: basedOn }]
      : []),
  ];
  const modelOptions: WorkerOption[] = [
    { label: 'Dynamic agent default', value: NONE },
    ...modelCatalog.map((entry) => ({
      label: entry.modelId,
      value: entry.modelId,
      ...(entry.description ? { description: entry.description } : {}),
    })),
    ...(model && !modelCatalog.some((entry) => entry.modelId === model)
      ? [{ label: `${model} (not in current catalog)`, value: model }]
      : []),
  ];

  async function submit() {
    if (!existing && !source) return;
    const def = {
      prompt,
      ...(description.trim() ? { description } : {}),
      ...(basedOn ? { basedOn } : {}),
      ...(model ? { model } : {}),
      ...(selectedTools !== undefined ? { tools: selectedTools } : {}),
    };
    setBusy(true);
    setError(null);
    try {
      const saved = existing
        ? await api.putCatalogAgent(existing.name, {
            ...catalogAgentBody(def),
            baseVersion: existing.version,
          })
        : await api.putCatalogAgent(name, promotionDraft({ name, ...def }, source!));
      onPromoted(saved);
    } catch (e) {
      setError(
        e instanceof ApiError
          ? { message: e.message, ...(e.issues ? { issues: e.issues } : {}) }
          : { message: e instanceof Error ? e.message : String(e) },
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      visible={visible}
      onDismiss={onDismiss}
      size="large"
      header={existing ? `Edit catalog agent ${existing.name}` : 'Promote to the dynamic agent catalog'}
      footer={
        <Box float="right">
          <SpaceBetween direction="horizontal" size="xs">
            <Button variant="link" onClick={onDismiss} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={!!nameError || !prompt.trim() || (!editing && !source)}
              onClick={() => void submit()}
            >
              {editing ? 'Save changes' : 'Promote to catalog'}
            </Button>
          </SpaceBetween>
        </Box>
      }
    >
      <SpaceBetween size="m">
        {!editing && (
          <Alert type="info">
            Catalog agents are offered to the planner for every workflow and run on the shared
            dynamic_agent harness. Promoting saves data only; nothing is deployed.
          </Alert>
        )}
        {runToolCalls && (
          <FormField
            label="Tool calls in this run"
            description={
              runToolCalls.taskIds.length === 0
                ? 'No task in this run used this agent.'
                : `Tasks ${runToolCalls.taskIds.join(', ')}, every attempt. ${
                    agent.tools === undefined
                      ? 'The agent ran with no tools list, so there is nothing to check against.'
                      : 'Checked against the tools list the agent ran with.'
                  }`
            }
            stretch
          >
            <ToolCallsSummary toolCalls={runToolCalls.toolCalls} toolsList={agent.tools} />
          </FormField>
        )}
        <FormField
          label="Catalog name"
          description={editing ? undefined : 'Plans refer to the agent by this name.'}
          errorText={editing ? undefined : nameError}
        >
          <Input
            value={name}
            readOnly={editing}
            onChange={({ detail }) => setName(detail.value)}
          />
        </FormField>
        <FormField label="Description" description="Shown to the planner next to the name." stretch>
          <Input value={description} onChange={({ detail }) => setDescription(detail.value)} />
        </FormField>
        <FormField label="Derived from" description="System worker whose instructions this agent builds on.">
          <Select
            selectedOption={basedOnOptions.find((option) => option.value === basedOn) ?? null}
            options={basedOnOptions}
            onChange={({ detail }) => setBasedOn(detail.selectedOption.value ?? NONE)}
          />
        </FormField>
        <FormField label="Model">
          <Select
            selectedOption={modelOptions.find((option) => option.value === model) ?? null}
            options={modelOptions}
            onChange={({ detail }) => setModel(detail.selectedOption.value ?? NONE)}
          />
        </FormField>
        <FormField
          label="Tools"
          description={toolsFieldDescription(selectedTools)}
          stretch
        >
          <Multiselect
            selectedOptions={(selectedTools ?? []).map((tool) => ({ label: tool, value: tool }))}
            options={dynamicToolOptions(tools, selectedTools)}
            onChange={({ detail }) =>
              setSelectedTools(
                detail.selectedOptions
                  .map((option) => option.value)
                  .filter((value): value is string => Boolean(value)),
              )
            }
            placeholder={TOOLS_PLACEHOLDER}
          />
        </FormField>
        <FormField label="Prompt" stretch>
          <Textarea rows={10} value={prompt} onChange={({ detail }) => setPrompt(detail.value)} />
        </FormField>
        {error && (
          <Alert type="error" header={error.message}>
            {(error.issues ?? []).map((issue) => (
              <div key={issue}>{issue}</div>
            ))}
          </Alert>
        )}
      </SpaceBetween>
    </Modal>
  );
}
