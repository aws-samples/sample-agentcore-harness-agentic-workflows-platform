/**
 * Run detail: live status header, task-progress bar, overview key-value
 * pairs (token usage / duration), tasks table with the pinned report row,
 * and an inline artifact viewer with markdown rendering and .md download.
 * Polls every 5s while running. A replanned run lists the dynamic agents its
 * plan generated (D-34): ones the replan added or changed were not reviewed,
 * so an admin may promote one. The overview says which saved plan the replan
 * started from and what it changed (D-36). Each task shows the tools its
 * session called, flagged when a dynamic or catalog agent went outside its
 * tools list (D-37). Tables wrap rather than scroll so every column fits
 * beside the report assistant drawer.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import ContentLayout from '@cloudscape-design/components/content-layout';
import Header from '@cloudscape-design/components/header';
import KeyValuePairs from '@cloudscape-design/components/key-value-pairs';
import ProgressBar from '@cloudscape-design/components/progress-bar';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Spinner from '@cloudscape-design/components/spinner';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import Table from '@cloudscape-design/components/table';
import {
  api,
  type DynamicAgent,
  type RunDetail,
  type SettingsResponse,
  type TaskView,
} from '../api';
import { isAdminUser, tokenClaims } from '../auth';
import Markdown from '../components/Markdown';
import PromoteDynamicAgentModal from '../components/PromoteDynamicAgentModal';
import ReportWorkspace from '../components/ReportWorkspace';
import { RunStatus, TaskStatus } from '../components/status';
import ToolCallsSummary from '../components/ToolCallsSummary';
import {
  activeCatalogNames,
  systemWorkerOptions,
  toolGuidanceLabel,
  workerKind,
} from '../dynamicAgents';
import { durationBetween, formatCount, formatDateTime } from '../format';
import { useRecordVisit } from '../recents';
import {
  agentOriginLabel,
  dynamicAgentChangesLabel,
  plannerAttemptsLabel,
  runPlanLabel,
} from '../runPlan';
import { useShell } from '../shell/AppShell';
import { mergeToolCalls, workerToolsList } from '../toolCalls';

const POLL_MS = 5_000; // deliberate: polling, no WebSocket dependency

interface ArtifactState {
  key: string;
  text: string | null;
}

export default function RunDetailPage() {
  const { runId = '' } = useParams();
  const { setBreadcrumbs, notify } = useShell();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [workflowName, setWorkflowName] = useState<string | null>(null);
  const [workflowOwner, setWorkflowOwner] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [artifact, setArtifact] = useState<ArtifactState | null>(null);
  const reportRef = useRef<HTMLDivElement | null>(null);
  // Settings drive worker-kind labels and the admin promote action.
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [promoting, setPromoting] = useState<DynamicAgent | null>(null);

  useEffect(() => {
    api
      .getSettings()
      .then(setSettings)
      .catch(() => setSettings(null));
  }, []);

  const refresh = useCallback(async () => {
    const result = await api.getRun(runId);
    setRun(result.run);
    setTasks(result.tasks);
    return result.run.status;
  }, [runId]);

  useEffect(() => {
    let timer: number | null = null;
    let cancelled = false;
    async function tick() {
      try {
        const status = await refresh();
        if (!cancelled && status === 'running') {
          timer = window.setTimeout(tick, POLL_MS);
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'load failed');
        }
      }
    }
    void tick();
    return () => {
      cancelled = true;
      if (timer) {
        window.clearTimeout(timer);
      }
    };
  }, [refresh]);

  // Resolve the workflow name for breadcrumbs/recents (single extra call).
  useEffect(() => {
    if (!run?.workflowId) return;
    let cancelled = false;
    api
      .getWorkflow(run.workflowId)
      .then((result) => {
        if (!cancelled) {
          setWorkflowName(result.workflow.name);
          setWorkflowOwner(result.workflow.createdBy);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [run?.workflowId]);

  const shortId = runId.slice(0, 8);

  useEffect(() => {
    if (!run) return;
    setBreadcrumbs([
      { text: 'Workflows', href: '/workflows' },
      { text: workflowName ?? run.workflowId.slice(0, 8), href: `/workflows/${run.workflowId}` },
      { text: `Run ${shortId}`, href: `/runs/${runId}` },
    ]);
  }, [setBreadcrumbs, run, workflowName, runId, shortId]);

  useRecordVisit(
    run
      ? {
          kind: 'run',
          id: runId,
          name: `Run ${shortId}${workflowName ? ` · ${workflowName}` : ''}`,
          href: `/runs/${runId}`,
        }
      : null,
  );

  async function openArtifact(key: string) {
    setArtifact({ key, text: null });
    setError(null);
    try {
      const { url } = await api.getArtifactUrl(runId, key);
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`artifact fetch failed: HTTP ${response.status}`);
      }
      setArtifact({ key, text: await response.text() });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'artifact fetch failed');
    }
  }

  function downloadArtifact() {
    if (!artifact?.text) return;
    const blob = new Blob([artifact.text], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = artifact.key.split('/').pop() ?? 'artifact.md';
    anchor.click();
    URL.revokeObjectURL(url);
  }

  if (!run) {
    return (
      <ContentLayout>
        {error ? (
          <Alert type="error" header="Couldn't load this run">
            {error}
          </Alert>
        ) : (
          <Box textAlign="center" padding="xxl">
            <Spinner size="large" />
          </Box>
        )}
      </ContentLayout>
    );
  }

  const workers = tasks.filter((task) => task.taskId !== '__report');
  const report = tasks.find((task) => task.taskId === '__report');
  const orderedTasks = report ? [...workers, report] : workers;
  // The run record's key tracks the LATEST version (user edits move it);
  // the report task record only ever knows the generated original.
  const reportKey = run.reportArtifactKey ?? report?.artifactKey;
  // Owner-or-admin mirrors the API's rule for saving report edits (UX
  // gating only — the server enforces it).
  const claims = tokenClaims();
  const me = claims?.['cognito:username'] ?? claims?.sub;
  const canEdit =
    isAdminUser() || (typeof me === 'string' && !!workflowOwner && me === workflowOwner);

  function showReport() {
    reportRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const generatedAgents = run.replanned ? (run.dynamicAgents ?? []) : [];
  const plannerAttempts = plannerAttemptsLabel(run);
  const agentChanges = dynamicAgentChangesLabel(run);
  const startedFromSaved = run.startingPlanVersion !== undefined;
  const canPromote = Boolean(settings?.isAdmin && settings.dynamicAgentsEnabled);
  const systemNames = systemWorkerOptions(settings?.agents ?? []).map((option) => option.value);
  const catalogNames = activeCatalogNames(settings?.dynamicAgentCatalog);
  const tasksUsing = (agentName: string) =>
    Object.entries(run.taskWorkers ?? {})
      .filter(([, worker]) => worker === agentName)
      .map(([taskId]) => taskId);
  const workerLabel = (taskId: string) => {
    const worker = run.taskWorkers?.[taskId];
    if (!worker) return '—';
    const kind = workerKind({ dynamicAgents: run.dynamicAgents }, worker, systemNames, catalogNames);
    return kind === 'system' ? worker : `${worker} · ${kind}`;
  };
  // The tools list a task's tool calls are checked against (none for the
  // report and system agents).
  const taskToolsList = (taskId: string) => {
    const worker = run.taskWorkers?.[taskId];
    if (!worker || taskId === '__report') return undefined;
    const kind = workerKind({ dynamicAgents: run.dynamicAgents }, worker, systemNames, catalogNames);
    return workerToolsList(kind, worker, run.dynamicAgents, settings?.dynamicAgentCatalog);
  };
  const agentToolCalls = (agentName: string) => {
    const taskIds = tasksUsing(agentName);
    return {
      taskIds,
      toolCalls: mergeToolCalls(
        tasks.filter((task) => taskIds.includes(task.taskId)).map((task) => task.toolCalls),
      ),
    };
  };

  const finished = tasks.filter((task) =>
    ['succeeded', 'failed', 'skipped'].includes(task.status),
  ).length;
  const percent = tasks.length > 0 ? Math.round((finished / tasks.length) * 100) : 0;
  const statusCounts = (['succeeded', 'running', 'pending', 'failed', 'skipped'] as const)
    .map((status) => ({ status, count: tasks.filter((task) => task.status === status).length }))
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.count} ${entry.status}`)
    .join(' · ');

  return (
    <ContentLayout
      header={
        <Header
          variant="h1"
          description={
            workflowName ? `${workflowName} · trigger: ${run.trigger}` : `trigger: ${run.trigger}`
          }
          actions={
            <SpaceBetween direction="horizontal" size="xs">
              <Button
                iconName="refresh"
                onClick={() => void refresh().catch(() => undefined)}
                ariaLabel="Refresh run"
              />
              <Button
                variant="primary"
                disabled={!reportKey}
                disabledReason="The report artifact isn't available yet."
                onClick={showReport}
              >
                View report
              </Button>
            </SpaceBetween>
          }
        >
          Run {shortId}
        </Header>
      }
    >
      <SpaceBetween size="l">
        {error && (
          <Alert type="error" dismissible onDismiss={() => setError(null)}>
            {error}
          </Alert>
        )}

        <Container header={<Header variant="h2">Overview</Header>}>
          <SpaceBetween size="l">
            <ProgressBar
              label="Task progress"
              value={percent}
              status={
                run.status === 'running'
                  ? 'in-progress'
                  : run.status === 'failed'
                    ? 'error'
                    : 'success'
              }
              resultText={
                run.status === 'succeeded'
                  ? 'All tasks finished'
                  : run.status === 'partial'
                    ? 'Finished with partial results — some tasks failed or were skipped'
                    : run.status === 'failed'
                      ? 'Run failed'
                      : undefined
              }
              additionalInfo={statusCounts || undefined}
            />
            {run.status === 'running' && (
              <StatusIndicator type="in-progress">
                Live — refreshing every {POLL_MS / 1000}s
              </StatusIndicator>
            )}
            <KeyValuePairs
              columns={4}
              items={[
                { label: 'Status', value: <RunStatus status={run.status} /> },
                { label: 'Plan', value: runPlanLabel(run) },
                { label: 'Started', value: formatDateTime(run.startedAt) },
                { label: 'Finished', value: formatDateTime(run.finishedAt) },
                { label: 'Duration', value: durationBetween(run.startedAt, run.finishedAt) },
                {
                  label: 'Tokens (in / out)',
                  value: `${formatCount(run.tokensInputTotal)} / ${formatCount(run.tokensOutputTotal)}`,
                },
                { label: 'Trigger', value: run.trigger },
                ...(plannerAttempts !== undefined
                  ? [{ label: 'Planner attempts', value: plannerAttempts }]
                  : []),
              ]}
            />
            {agentChanges !== undefined && (
              // Its own row: the list of agent names is too long for a
              // quarter-width cell.
              <KeyValuePairs
                columns={1}
                items={[
                  {
                    label: 'Saved dynamic agents changed by the replan',
                    value: <span className="break-anywhere">{agentChanges}</span>,
                  },
                ]}
              />
            )}
          </SpaceBetween>
        </Container>

        <Table
          items={orderedTasks}
          trackBy="taskId"
          wrapLines
          header={
            <Header variant="h2" counter={`(${orderedTasks.length})`}>
              Tasks
            </Header>
          }
          columnDefinitions={[
            // The worker sits under the task id rather than in its own
            // column, and the short columns keep a minimum width, so all
            // columns fit beside the report assistant drawer at 1440 px.
            {
              id: 'task',
              header: 'Task · worker',
              minWidth: 120,
              cell: (task) =>
                task.taskId === '__report' ? (
                  <Box fontWeight="bold">report</Box>
                ) : (
                  <>
                    <span className="break-anywhere">{task.taskId}</span>
                    <Box variant="small" color="text-body-secondary">
                      <span className="break-anywhere">{workerLabel(task.taskId)}</span>
                    </Box>
                  </>
                ),
            },
            {
              id: 'status',
              header: 'Status',
              minWidth: 110,
              cell: (task) => (
                <span className="no-wrap">
                  <TaskStatus status={task.status} />
                </span>
              ),
            },
            { id: 'detail', header: 'Detail', cell: (task) => task.statusReason ?? '—' },
            {
              id: 'tokens',
              header: 'Tokens (in / out)',
              minWidth: 85,
              cell: (task) =>
                task.tokens
                  ? `${formatCount(task.tokens.inputTokens)} / ${formatCount(task.tokens.outputTokens)}`
                  : '—',
            },
            {
              // Retries reuse the task's harness session, so the counts
              // include every attempt (D-37).
              id: 'toolCalls',
              header: 'Tool calls (all attempts)',
              minWidth: 110,
              cell: (task) =>
                task.toolCalls ? (
                  <ToolCallsSummary
                    toolCalls={task.toolCalls}
                    toolsList={taskToolsList(task.taskId)}
                  />
                ) : (
                  '—'
                ),
            },
            {
              id: 'duration',
              header: 'Duration',
              minWidth: 70,
              cell: (task) => durationBetween(task.startedAt, task.finishedAt),
            },
            {
              id: 'output',
              header: 'Output',
              minWidth: 80,
              cell: (task) =>
                task.taskId === '__report' && reportKey ? (
                  <Button variant="inline-link" onClick={showReport}>
                    View report
                  </Button>
                ) : task.artifactKey ? (
                  <Button
                    variant="inline-link"
                    onClick={() => void openArtifact(task.artifactKey!)}
                  >
                    View
                  </Button>
                ) : (
                  '—'
                ),
            },
          ]}
          empty={
            <Box textAlign="center" color="inherit" padding="s">
              <Box color="text-body-secondary">No tasks recorded for this run.</Box>
            </Box>
          }
        />

        {generatedAgents.length > 0 && (
          <Container
            header={
              <Header
                variant="h2"
                counter={`(${generatedAgents.length})`}
                description={
                  startedFromSaved
                    ? `The dynamic agents this run's plan defined. The replan started from saved plan v${run.startingPlanVersion}; agents it added or changed were not reviewed before they ran.`
                    : 'The planner defined these dynamic agents while replanning this run. Nobody reviewed them before they ran.'
                }
              >
                {startedFromSaved ? 'Generated this run' : 'Generated this run (not reviewed)'}
              </Header>
            }
          >
            <Table
              variant="embedded"
              items={generatedAgents}
              trackBy="name"
              wrapLines
              columnDefinitions={[
                {
                  id: 'name',
                  header: 'Name',
                  minWidth: 150,
                  cell: (agent) => {
                    const origin = agentOriginLabel(agent.name, run);
                    return (
                      <>
                        <span className="break-anywhere">{agent.name}</span>
                        {origin && (
                          <Box variant="small" color="text-body-secondary">
                            {origin}
                          </Box>
                        )}
                      </>
                    );
                  },
                },
                {
                  id: 'basedOn',
                  header: 'Derived from',
                  minWidth: 90,
                  cell: (agent) => <span className="break-anywhere">{agent.basedOn ?? '—'}</span>,
                },
                {
                  id: 'model',
                  header: 'Model',
                  minWidth: 100,
                  cell: (agent) => (
                    <span className="break-anywhere">{agent.model ?? 'dynamic agent default'}</span>
                  ),
                },
                {
                  id: 'tools',
                  header: 'Tools',
                  minWidth: 100,
                  cell: (agent) => (
                    <span className="break-anywhere">{toolGuidanceLabel(agent.tools)}</span>
                  ),
                },
                {
                  id: 'usedBy',
                  header: 'Used by tasks',
                  minWidth: 85,
                  cell: (agent) => (
                    <span className="break-anywhere">
                      {tasksUsing(agent.name).join(', ') || '—'}
                    </span>
                  ),
                },
                ...(canPromote
                  ? [
                      {
                        id: 'actions',
                        header: 'Actions',
                        minWidth: 105,
                        cell: (agent: DynamicAgent) => (
                          <span className="no-wrap">
                            <Button variant="inline-link" onClick={() => setPromoting(agent)}>
                              Promote
                            </Button>
                          </span>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </Container>
        )}

        {promoting && settings && (
          <PromoteDynamicAgentModal
            visible
            agent={promoting}
            source={{ workflowId: run.workflowId, runId: run.runId, agentName: promoting.name }}
            modelCatalog={settings.org.modelCatalog ?? settings.deployedModelCatalog ?? []}
            tools={settings.dynamicAgentTools ?? []}
            systemWorkers={systemWorkerOptions(settings.agents)}
            runToolCalls={agentToolCalls(promoting.name)}
            onDismiss={() => setPromoting(null)}
            onPromoted={(saved) => {
              setPromoting(null);
              notify({
                type: 'success',
                content: `Promoted "${saved.name}" to the dynamic agent catalog — the planner sees it on the next draft or run.`,
              });
              api
                .getSettings()
                .then(setSettings)
                .catch(() => undefined);
            }}
          />
        )}

        {artifact && (
          <Container
            header={
              <Header
                variant="h2"
                actions={
                  <SpaceBetween direction="horizontal" size="xs">
                    <Button
                      iconName="download"
                      onClick={downloadArtifact}
                      disabled={!artifact.text}
                    >
                      Download .md
                    </Button>
                    <Button onClick={() => setArtifact(null)}>Close</Button>
                  </SpaceBetween>
                }
              >
                {artifact.key.split('/').slice(-2).join('/')}
              </Header>
            }
          >
            {artifact.text === null ? (
              <StatusIndicator type="loading">Loading artifact…</StatusIndicator>
            ) : (
              <Markdown text={artifact.text} />
            )}
          </Container>
        )}

        {reportKey && (
          <div ref={reportRef}>
            <ReportWorkspace
              runId={runId}
              reportArtifactKey={reportKey}
              reportVersions={run.reportVersions}
              canEdit={canEdit}
              onSaved={() => void refresh().catch(() => undefined)}
            />
          </div>
        )}
      </SpaceBetween>
    </ContentLayout>
  );
}
