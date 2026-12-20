/**
 * AgenticWorkflow — the generic plan interpreter.
 *
 * One Standard state machine executes ANY valid plan document:
 *
 *   PrepareRun → [loop: ForEachWave (sequential) → ForEachTask (parallel)
 *     → PrepareTaskInput → [skip?] → invokeHarness → PersistArtifact
 *   → EvaluateRunHealth] → PrepareReportInput → invokeHarness
 *   → PersistReport → FinalizeRun
 *
 * Failure handling is policy-driven per workflow (D-20):
 * - contain (default): every task-level error is caught into
 *   RecordTaskFailure (persist-artifact in failure mode) so one bad task
 *   never fails the wave — downstream tasks are skipped by dependency checks
 *   and the report notes the gaps.
 * - fail-fast: the first recorded task failure raises FailFastStop, failing
 *   the wave into the finalize catch — the run stops, no report.
 * - retry-run: EvaluateRunHealth resets failed/skipped tasks and loops the
 *   waves for up to the workflow's maxAttempts (≤3) passes before falling
 *   back to contain semantics.
 *
 * The harness invocation uses the native Step Functions integration via
 * CustomState (no aws-stepfunctions-tasks class exists yet). The service
 * resource string and parameter shape are construct props so integration
 * changes — including activating per-invocation allowedTools/model
 * overrides — need no construct changes.
 */
import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { Duration, Fn, Names, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { REPORT_TASK_ID, type CatalogModel } from '@agentic-platform/plan-schema';
import { HarnessAgent } from './harness-agent';

/** Default SF service integration resource for harness invocation. */
export const DEFAULT_INVOKE_HARNESS_RESOURCE =
  'arn:aws:states:::bedrockagentcore:invokeHarness';

export interface AgenticWorkflowProps {
  /** Single-table store for workflow/plan/run/task records. */
  readonly table: dynamodb.ITable;
  /** Artifact bucket (task outputs + report). */
  readonly artifactsBucket: s3.IBucket;
  /**
   * Worker registry: plan `worker` keys → HarnessAgent or harness ARN.
   * Must include the report worker key.
   */
  readonly workers: Record<string, HarnessAgent | string>;
  /**
   * Planner harness for `planMode: replan-each-run` workflows.
   * When omitted, replan-mode workflows fall back to their saved plan.
   */
  readonly planner?: HarnessAgent | string;
  /**
   * Shared harness that runs planner-defined dynamic agents and promoted
   * catalog agents with per-invocation prompt and model overrides. When
   * omitted, dynamic agents are disabled. Never part of `workers`.
   *
   * A string ARN also needs the `CONFIG/AGENT#dynamic_agent` record in the
   * workflow table (`defaultInstructions`, `defaultModelId`, optional
   * `defaultMaxTokens` and `defaultTools`), which `AgenticFoundation` seeds
   * only for a `HarnessAgent`. Without it every dynamic task fails with
   * "dynamic_agent runtime config is not seeded".
   */
  readonly dynamicAgent?: HarnessAgent | string;
  /**
   * Dedicated retrier for harness throttling errors, added before the
   * generic retrier (15s interval, backoff 2, 2-minute max delay, full
   * jitter). Default: unset.
   */
  readonly throttleRetry?: { errors: string[]; maxAttempts?: number };
  /**
   * Bedrock models the planner may assign per task via `modelOverride`
   *, each with complexity guidance (e.g. "fast — simple extraction").
   * Offered to the planner in its user message, enforced by semantic plan
   * validation, and applied as a per-invocation model override (D-18).
   * Omit to disable per-task model selection.
   */
  readonly modelCatalog?: CatalogModel[];
  /** Parallel task fan-out within a wave. Default: 5 (quota-friendly). */
  readonly maxConcurrency?: number;
  /** Override the invokeHarness service resource. */
  readonly invokeHarnessServiceResource?: string;
  /**
   * Override the invokeHarness Parameters mapping. Default passes
   * HarnessArn/RuntimeSessionId/Messages from `$.prep.taskInput`. Spike 0.3
   * extends this with AllowedTools/ModelId overrides (already computed and
   * returned by PrepareTaskInput, forward-compatible).
   */
  readonly invokeParameters?: Record<string, unknown>;
  /** Lambda timeout for the interpreter handlers. Default: 120s. */
  readonly handlerTimeout?: Duration;
  /** X-Ray tracing on the state machine. Default: true. */
  readonly tracingEnabled?: boolean;
  /** Removal policy of the interpreter log group. Default: RETAIN. */
  readonly removalPolicy?: RemovalPolicy;
}

export class AgenticWorkflow extends Construct {
  public readonly stateMachine: sfn.StateMachine;
  public readonly workerArns: Record<string, string>;
  /** Names + descriptions + real tool scopes, for planner grounding (D-14). */
  public readonly workerCatalog: Array<{
    name: string;
    description?: string;
    tools?: string[];
  }>;
  /** Models offered for per-task assignment, for API-layer reuse (D-18). */
  public readonly modelCatalog: CatalogModel[];
  /** The dynamic_agent harness ARN, when dynamic agents are enabled. */
  public readonly dynamicAgentArn?: string;
  public readonly handlers: Record<string, lambda.Function>;

  constructor(scope: Construct, id: string, props: AgenticWorkflowProps) {
    super(scope, id);

    this.workerArns = Object.fromEntries(
      Object.entries(props.workers).map(([name, ref]) => [
        name,
        typeof ref === 'string' ? ref : ref.harnessArn,
      ]),
    );
    if (Object.keys(this.workerArns).length === 0) {
      throw new Error('AgenticWorkflow requires at least one worker harness');
    }

    const baseEnv = {
      TABLE_NAME: props.table.tableName,
      BUCKET_NAME: props.artifactsBucket.bucketName,
    };
    // Worker catalog with real tool names — the planner invents tool names
    // without it (live finding D-14). HarnessAgent workers contribute their
    // gateway tool scope; ARN-only workers contribute their name.
    this.workerCatalog = Object.entries(props.workers).map(([name, ref]) => {
      if (typeof ref === 'string') {
        return { name };
      }
      return {
        name,
        ...(ref.config.description ? { description: ref.config.description } : {}),
        tools: ref.config.tools.flatMap((tool) =>
          tool.type === 'agentcore_gateway' ? (tool.allowedTools ?? []) : [],
        ),
      };
    });

    this.modelCatalog = props.modelCatalog ?? [];

    const plannerArn = props.planner
      ? typeof props.planner === 'string'
        ? props.planner
        : props.planner.harnessArn
      : undefined;
    if (props.dynamicAgent) {
      this.dynamicAgentArn =
        typeof props.dynamicAgent === 'string'
          ? props.dynamicAgent
          : props.dynamicAgent.harnessArn;
    }
    const dynamicEnv: Record<string, string> = this.dynamicAgentArn
      ? { DYNAMIC_AGENT_HARNESS_ARN: this.dynamicAgentArn }
      : {};
    const prepareRunFn = this.createHandler(
      'PrepareRunFn',
      'prepare-run',
      {
        TABLE_NAME: props.table.tableName,
        WORKER_HARNESS_MAP: JSON.stringify(this.workerArns),
        // The full worker catalog is deploy-seeded into the table by
        // AgenticFoundation (rich descriptions exceeded the 4KB Lambda env
        // limit — live deploy finding); handlers read it at runtime.
        ...(this.modelCatalog.length > 0
          ? { MODEL_CATALOG: JSON.stringify(this.modelCatalog) }
          : {}),
        ...(plannerArn ? { PLANNER_HARNESS_ARN: plannerArn } : {}),
        ...dynamicEnv,
      },
      props,
      // Replanning holds the Lambda open for the planner invocation.
      Duration.minutes(10),
    );
    if (plannerArn) {
      prepareRunFn.addToRolePolicy(
        new iam.PolicyStatement({
          // Both actions: data plane authorizes as InvokeAgentRuntime (D-12).
          actions: [
            'bedrock-agentcore:InvokeHarness',
            'bedrock-agentcore:InvokeAgentRuntime',
          ],
          resources: [plannerArn, `${plannerArn}/*`],
        }),
      );
    }
    const prepareTaskFn = this.createHandler(
      'PrepareTaskInputFn',
      'prepare-task-input',
      {
        ...baseEnv,
        WORKER_HARNESS_MAP: JSON.stringify(this.workerArns),
        ...dynamicEnv,
      },
      props,
    );
    // Every HarnessAgent the interpreter invokes for a task or the report,
    // so PersistArtifact can read the task session's tool calls (D-37).
    // ARN-only workers have no memory ARN at synth time and are left out.
    // Values are memory ids, not ARNs, to stay well inside the 4 KB Lambda
    // environment limit.
    const sessionHarnesses = [
      ...new Set(
        [
          ...Object.values(props.workers),
          ...(props.dynamicAgent ? [props.dynamicAgent] : []),
        ].filter((ref): ref is HarnessAgent => typeof ref !== 'string'),
      ),
    ];
    const harnessMemoryMap = Object.fromEntries(
      sessionHarnesses.map((agent) => [
        agent.harnessArn,
        Fn.select(1, Fn.split('/', agent.memoryArn)),
      ]),
    );
    const persistFn = this.createHandler(
      'PersistArtifactFn',
      'persist-artifact',
      {
        ...baseEnv,
        ...(sessionHarnesses.length > 0
          ? { HARNESS_MEMORY_MAP: JSON.stringify(harnessMemoryMap) }
          : {}),
      },
      props,
    );
    for (const agent of sessionHarnesses) {
      agent.grantReadSessionEvents(persistFn);
    }
    const finalizeFn = this.createHandler('FinalizeRunFn', 'finalize-run', {
      TABLE_NAME: props.table.tableName,
    }, props);
    const evaluateFn = this.createHandler(
      'EvaluateRunHealthFn',
      'evaluate-run-health',
      { TABLE_NAME: props.table.tableName },
      props,
    );
    this.handlers = {
      prepareRun: prepareRunFn,
      prepareTaskInput: prepareTaskFn,
      persistArtifact: persistFn,
      finalizeRun: finalizeFn,
      evaluateRunHealth: evaluateFn,
    };

    props.table.grantReadWriteData(prepareRunFn);
    props.table.grantReadWriteData(prepareTaskFn);
    props.table.grantReadWriteData(persistFn);
    props.table.grantReadWriteData(finalizeFn);
    props.table.grantReadWriteData(evaluateFn);
    props.artifactsBucket.grantRead(prepareTaskFn);
    props.artifactsBucket.grantReadWrite(persistFn);

    // --- Task iterator (inner Map) -------------------------------------
    const prepareTask = new tasks.LambdaInvoke(this, 'PrepareTaskInput', {
      lambdaFunction: prepareTaskFn,
      payload: sfn.TaskInput.fromObject({
        'runId.$': '$.runId',
        'workflowId.$': '$.workflowId',
        'taskId.$': '$.taskId',
      }),
      payloadResponseOnly: true,
      resultPath: '$.prep',
    });
    const invokeWorker = this.createInvokeState('InvokeWorkerHarness', props);
    // Override paths (D-18 model, D-19 prompts): SF JSONPath Parameters
    // cannot conditionally include a field, so override-carrying tasks route
    // to twin states whose templates add the override fields. PrepareTaskInput
    // emits systemPrompt+model together (WithOverrides) or model alone
    // (WithModel); tasks without overrides keep the exact live-verified
    // minimal template (D-15).
    const invokeWorkerWithModel = this.createInvokeState(
      'InvokeWorkerHarnessWithModel',
      props,
      { withModel: true },
    );
    const invokeWorkerWithOverrides = this.createInvokeState(
      'InvokeWorkerHarnessWithOverrides',
      props,
      { withModel: true, withSystemPrompt: true },
    );
    const persistTask = new tasks.LambdaInvoke(this, 'PersistArtifact', {
      lambdaFunction: persistFn,
      payload: sfn.TaskInput.fromObject({
        'runId.$': '$.runId',
        'workflowId.$': '$.workflowId',
        'taskId.$': '$.taskId',
        'harnessArn.$': '$.prep.taskInput.harnessArn',
        'invocation.$': '$.invocation',
      }),
      payloadResponseOnly: true,
      resultPath: sfn.JsonPath.DISCARD,
    });
    const recordTaskFailure = new tasks.LambdaInvoke(this, 'RecordTaskFailure', {
      lambdaFunction: persistFn,
      payload: sfn.TaskInput.fromObject({
        'runId.$': '$.runId',
        'workflowId.$': '$.workflowId',
        'taskId.$': '$.taskId',
        'harnessArn.$': '$.prep.taskInput.harnessArn',
        'failure.$': '$.error',
      }),
      payloadResponseOnly: true,
      // The failure record carries the fail-fast verdict (D-20).
      resultPath: '$.failed',
    });
    const taskDone = new sfn.Pass(this, 'TaskDone');
    // fail-fast (D-20): failing this iteration fails the inner Map, which
    // fails the wave; the wave-level catch routes to FinalizeRun, whose
    // straggler sweep marks unfinished tasks and fails the run. Sibling
    // iterations in flight are terminated by Step Functions.
    const failFastStop = new sfn.Fail(this, 'FailFastStop', {
      error: 'TaskFailedFailFast',
      cause: 'failurePolicy=fail-fast: a task failed, stopping the run (D-20)',
    });
    const failFastCheck = new sfn.Choice(this, 'ShouldFailFast')
      .when(
        sfn.Condition.and(
          sfn.Condition.isPresent('$.failed.failFast'),
          sfn.Condition.booleanEquals('$.failed.failFast', true),
        ),
        failFastStop,
      )
      .otherwise(taskDone);

    // A failed PrepareTaskInput leaves no $.prep, and a JSONPath to a
    // missing field fails the execution, so give the failure record an
    // empty harness (no session ran, so there are no tool calls to read).
    const noTaskInput = new sfn.Pass(this, 'NoTaskInput', {
      result: sfn.Result.fromObject({ taskInput: { harnessArn: '' } }),
      resultPath: '$.prep',
    });
    noTaskInput.next(recordTaskFailure);
    prepareTask.addCatch(noTaskInput, { resultPath: '$.error' });
    invokeWorker.addCatch(recordTaskFailure, { resultPath: '$.error' });
    invokeWorkerWithModel.addCatch(recordTaskFailure, { resultPath: '$.error' });
    invokeWorkerWithOverrides.addCatch(recordTaskFailure, {
      resultPath: '$.error',
    });
    persistTask.addCatch(recordTaskFailure, { resultPath: '$.error' });
    recordTaskFailure.next(failFastCheck);
    invokeWorker.next(persistTask);
    invokeWorkerWithModel.next(persistTask);
    invokeWorkerWithOverrides.next(persistTask);
    persistTask.next(taskDone);

    const isRunnable = new sfn.Choice(this, 'IsTaskRunnable')
      .when(sfn.Condition.booleanEquals('$.prep.skip', true), taskDone)
      .when(
        sfn.Condition.isPresent('$.prep.taskInput.systemPrompt'),
        invokeWorkerWithOverrides,
      )
      .when(
        sfn.Condition.isPresent('$.prep.taskInput.model'),
        invokeWorkerWithModel,
      )
      .otherwise(invokeWorker);
    const taskChain = prepareTask.next(isRunnable);

    const forEachTask = new sfn.Map(this, 'ForEachTask', {
      itemsPath: '$.wave',
      maxConcurrency: props.maxConcurrency ?? 5,
      itemSelector: {
        'taskId.$': '$$.Map.Item.Value',
        'runId.$': '$.runId',
        'workflowId.$': '$.workflowId',
      },
      resultPath: sfn.JsonPath.DISCARD,
    });
    forEachTask.itemProcessor(taskChain);

    // --- Waves (outer Map, strictly sequential) ------------------------
    const forEachWave = new sfn.Map(this, 'ForEachWave', {
      itemsPath: '$.runContext.waves',
      maxConcurrency: 1,
      itemSelector: {
        'wave.$': '$$.Map.Item.Value',
        'runId.$': '$.runContext.runId',
        'workflowId.$': '$.runContext.workflowId',
      },
      resultPath: sfn.JsonPath.DISCARD,
    });
    forEachWave.itemProcessor(forEachTask);

    // --- Entry + report + finalize -------------------------------------
    const prepareRun = new tasks.LambdaInvoke(this, 'PrepareRun', {
      lambdaFunction: prepareRunFn,
      payload: sfn.TaskInput.fromObject({
        'input.$': '$',
        'executionName.$': '$$.Execution.Name',
        'executionArn.$': '$$.Execution.Id',
      }),
      payloadResponseOnly: true,
      resultPath: '$.runContext',
    });

    const finalize = new tasks.LambdaInvoke(this, 'FinalizeRun', {
      lambdaFunction: finalizeFn,
      payload: sfn.TaskInput.fromObject({
        'runId.$': '$.runContext.runId',
        'workflowId.$': '$.runContext.workflowId',
      }),
      payloadResponseOnly: true,
      resultPath: '$.final',
    });

    const prepareReport = new tasks.LambdaInvoke(this, 'PrepareReportInput', {
      lambdaFunction: prepareTaskFn,
      payload: sfn.TaskInput.fromObject({
        'runId.$': '$.runContext.runId',
        'workflowId.$': '$.runContext.workflowId',
        taskId: REPORT_TASK_ID,
      }),
      payloadResponseOnly: true,
      resultPath: '$.prep',
    });
    const invokeReport = this.createInvokeState('InvokeReportHarness', props);
    // Report twin for admin prompt overrides (D-19); PrepareTaskInput emits
    // systemPrompt+model together for the report when an override applies.
    const invokeReportWithOverrides = this.createInvokeState(
      'InvokeReportHarnessWithOverrides',
      props,
      { withModel: true, withSystemPrompt: true },
    );
    const persistReport = new tasks.LambdaInvoke(this, 'PersistReport', {
      lambdaFunction: persistFn,
      payload: sfn.TaskInput.fromObject({
        'runId.$': '$.runContext.runId',
        'workflowId.$': '$.runContext.workflowId',
        taskId: REPORT_TASK_ID,
        'harnessArn.$': '$.prep.taskInput.harnessArn',
        'invocation.$': '$.invocation',
      }),
      payloadResponseOnly: true,
      resultPath: sfn.JsonPath.DISCARD,
    });
    const recordReportFailure = new tasks.LambdaInvoke(this, 'RecordReportFailure', {
      lambdaFunction: persistFn,
      payload: sfn.TaskInput.fromObject({
        'runId.$': '$.runContext.runId',
        'workflowId.$': '$.runContext.workflowId',
        taskId: REPORT_TASK_ID,
        'harnessArn.$': '$.prep.taskInput.harnessArn',
        'failure.$': '$.error',
      }),
      payloadResponseOnly: true,
      resultPath: sfn.JsonPath.DISCARD,
    });

    // Same as NoTaskInput: PrepareReportInput failed, so there is no $.prep.
    const noReportInput = new sfn.Pass(this, 'NoReportInput', {
      result: sfn.Result.fromObject({ taskInput: { harnessArn: '' } }),
      resultPath: '$.prep',
    });
    noReportInput.next(recordReportFailure);
    prepareReport.addCatch(noReportInput, { resultPath: '$.error' });
    invokeReport.addCatch(recordReportFailure, { resultPath: '$.error' });
    invokeReportWithOverrides.addCatch(recordReportFailure, {
      resultPath: '$.error',
    });
    persistReport.addCatch(recordReportFailure, { resultPath: '$.error' });
    recordReportFailure.next(finalize);
    // A catastrophic wave failure still finalizes (straggler sweep marks the run).
    forEachWave.addCatch(finalize, { resultPath: '$.error' });

    invokeReport.next(persistReport);
    invokeReportWithOverrides.next(persistReport);
    persistReport.next(finalize);
    const reportRoute = new sfn.Choice(this, 'ReportHasOverrides')
      .when(
        sfn.Condition.isPresent('$.prep.taskInput.systemPrompt'),
        invokeReportWithOverrides,
      )
      .otherwise(invokeReport);

    prepareReport.next(reportRoute);

    // Failure policy routing (D-20): after every full pass of the waves,
    // EvaluateRunHealth decides — retry (loop back into the waves after the
    // handler reset failed/skipped tasks), report (clean pass, contain, or
    // retry-run exhausted), or stop (fail-fast tail case) → finalize.
    const evaluateHealth = new tasks.LambdaInvoke(this, 'EvaluateRunHealth', {
      lambdaFunction: evaluateFn,
      payload: sfn.TaskInput.fromObject({
        'runId.$': '$.runContext.runId',
        'workflowId.$': '$.runContext.workflowId',
      }),
      payloadResponseOnly: true,
      resultPath: '$.health',
    });
    evaluateHealth.addCatch(finalize, { resultPath: '$.error' });
    const routeAfterWaves = new sfn.Choice(this, 'RouteAfterWaves')
      .when(sfn.Condition.booleanEquals('$.health.retry', true), forEachWave)
      .when(sfn.Condition.booleanEquals('$.health.report', true), prepareReport)
      .otherwise(finalize);

    const definition = prepareRun
      .next(forEachWave)
      .next(evaluateHealth)
      .next(routeAfterWaves);

    // Named under /aws/vendedlogs/ so Step Functions does not add it to the
    // account's 5,120-character CloudWatch Logs resource policy (one entry
    // per workload stack would eventually fail state machine updates). The
    // stack GUID suffix keeps the name free after a retained group outlives
    // a destroyed stack (D-38).
    const stackGuid = Fn.select(2, Fn.split('/', Stack.of(this).stackId));
    const interpreterLogs = new logs.LogGroup(this, 'InterpreterLogs', {
      logGroupName: `/aws/vendedlogs/states/${Names.uniqueResourceName(this, {
        maxLength: 200,
        separator: '-',
      })}-interpreter-${stackGuid}`,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: props.removalPolicy ?? RemovalPolicy.RETAIN,
    });
    this.stateMachine = new sfn.StateMachine(this, 'Interpreter', {
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      tracingEnabled: props.tracingEnabled ?? true,
      // ALL execution events for the audit trail (WA SEC-L3), but no
      // execution data, so task outputs and report text never reach logs.
      logs: {
        destination: interpreterLogs,
        level: sfn.LogLevel.ALL,
        includeExecutionData: false,
      },
      comment:
        'Agentic plan interpreter: waves of parallel harness invocations with skip propagation and idempotent persistence',
    });

    // CustomState resources are not auto-granted: allow invoking every
    // registered worker harness and the dynamic_agent harness (and their
    // endpoints), nothing else.
    const workerResourceArns = [
      ...Object.values(this.workerArns),
      ...(this.dynamicAgentArn ? [this.dynamicAgentArn] : []),
    ].flatMap((arn) => [arn, `${arn}/*`]);
    this.stateMachine.addToRolePolicy(
      new iam.PolicyStatement({
        // Both actions: data plane authorizes as InvokeAgentRuntime (D-12).
        actions: [
          'bedrock-agentcore:InvokeHarness',
          'bedrock-agentcore:InvokeAgentRuntime',
        ],
        resources: workerResourceArns,
      }),
    );
  }

  public grantStartExecution(grantee: iam.IGrantable): iam.Grant {
    return this.stateMachine.grantStartExecution(grantee);
  }

  private createInvokeState(
    id: string,
    props: AgenticWorkflowProps,
    overrides: { withModel?: boolean; withSystemPrompt?: boolean } = {},
  ): sfn.CustomState {
    const baseParameters = props.invokeParameters ?? {
      'HarnessArn.$': '$.prep.taskInput.harnessArn',
      'RuntimeSessionId.$': '$.prep.taskInput.sessionId',
      'Messages.$': '$.prep.taskInput.messages',
    };
    // PascalCase override fields emitted by PrepareTaskInput (D-18/D-19,
    // casing convention live-verified for Messages in D-15):
    // Model = { BedrockModelConfig: { ModelId } }, SystemPrompt = [{ Text }].
    const state = new sfn.CustomState(this, id, {
      stateJson: {
        Type: 'Task',
        Resource:
          props.invokeHarnessServiceResource ?? DEFAULT_INVOKE_HARNESS_RESOURCE,
        Parameters: {
          ...baseParameters,
          ...(overrides.withModel ? { 'Model.$': '$.prep.taskInput.model' } : {}),
          ...(overrides.withSystemPrompt
            ? { 'SystemPrompt.$': '$.prep.taskInput.systemPrompt' }
            : {}),
        },
        ResultPath: '$.invocation',
      },
    });
    // Dedicated throttling retrier first, when configured: SF uses the
    // first retrier whose errors match.
    if (props.throttleRetry) {
      state.addRetry({
        errors: props.throttleRetry.errors,
        interval: Duration.seconds(15),
        maxAttempts: props.throttleRetry.maxAttempts ?? 5,
        backoffRate: 2,
        maxDelay: Duration.minutes(2),
        jitterStrategy: sfn.JitterType.FULL,
      });
    }
    // Throttle/transient-friendly retries before failure containment kicks
    // in. Full jitter spreads parallel tasks (one shared dynamic_agent
    // harness) so their retries do not land together.
    state.addRetry({
      errors: ['States.TaskFailed', 'States.Timeout'],
      interval: Duration.seconds(10),
      maxAttempts: 2,
      backoffRate: 2,
      maxDelay: Duration.minutes(2),
      jitterStrategy: sfn.JitterType.FULL,
    });
    return state;
  }

  private createHandler(
    id: string,
    name: string,
    environment: Record<string, string>,
    props: AgenticWorkflowProps,
    timeoutOverride?: Duration,
  ): lambda.Function {
    return new lambda.Function(this, id, {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(handlersRoot(), name)),
      timeout: timeoutOverride ?? props.handlerTimeout ?? Duration.seconds(120),
      memorySize: 512,
      environment,
      description: `Agentic workflow interpreter handler: ${name}`,
      // Active tracing so harness invocations receive a sampled trace
      // context — without it the AgentCore runtime falls back to the
      // account Default sampling rule (5%/1-per-sec) and effectively no
      // invocation is captured in GenAI Observability (live finding).
      tracing: lambda.Tracing.ACTIVE,
      // Bounded retention (WA review: default is never-expire).
      logRetention: logs.RetentionDays.THREE_MONTHS,
    });
  }
}

/** Directory holding the esbuild handler bundles (dist/handlers). */
export function handlersRoot(): string {
  const candidates = [
    // Compiled library: dist/src/*.js → dist/handlers
    path.join(__dirname, '..', 'handlers'),
    // TS sources (vitest): src/*.ts → ../dist/handlers
    path.join(__dirname, '..', 'dist', 'handlers'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    'Handler bundles not found. Build @agentic-platform/constructs first (npm run build).',
  );
}
