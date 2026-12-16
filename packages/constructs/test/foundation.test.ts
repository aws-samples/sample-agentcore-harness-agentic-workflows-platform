import { App, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { AgenticFoundation } from '../src/agentic-foundation';
import type { AgenticFoundationProps } from '../src/agentic-foundation';
import type { HarnessConfigInput } from '@agentic-platform/plan-schema';

const MODEL_ID = 'apac.anthropic.claude-sonnet-test';

function synth() {
  const app = new App();
  const stack = new Stack(app, 'TestStack');
  const foundation = new AgenticFoundation(stack, 'Workload', {
    workloadName: 'marketing-workflow',
    defaultModelId: MODEL_ID,
    agents: [
      { name: 'planner', instructions: 'Decompose research goals into plans.' },
      {
        name: 'web_research',
        instructions: 'Research the web.',
        tools: [{ type: 'agentcore_browser' }],
      },
      { name: 'report_generator', instructions: 'Assemble research briefs.' },
      { name: 'report_chat', instructions: 'Answer questions about a report.' },
    ],
    maxConcurrency: 3,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  return { template: Template.fromStack(stack), foundation };
}

describe('AgenticFoundation', () => {
  it('provisions the five-layer foundation from configs alone', () => {
    const { template } = synth();
    template.resourceCountIs('AWS::BedrockAgentCore::Harness', 4);
    // Interpreter + the memory-janitor provider's waiter state machine.
    template.resourceCountIs('AWS::StepFunctions::StateMachine', 2);
    template.resourceCountIs('AWS::Scheduler::ScheduleGroup', 1);
    template.resourceCountIs('AWS::SQS::Queue', 1);
    template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
    });
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: Match.objectLike({
        BlockPublicAcls: true,
        RestrictPublicBuckets: true,
      }),
      VersioningConfiguration: { Status: 'Enabled' },
    });
    template.hasResourceProperties('AWS::KMS::Key', {
      EnableKeyRotation: true,
    });
  });

  it('wires the interpreter with the native invokeHarness integration', () => {
    const { template } = synth();
    const json = JSON.stringify(template.toJSON());
    expect(json).toContain('bedrockagentcore:invokeHarness');
    // Both Maps (waves + tasks) present in the definition.
    expect(json).toContain('ForEachWave');
    expect(json).toContain('ForEachTask');
  });

  it('logs every interpreter event without execution data and enforces TLS on the alarm topic', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      LoggingConfiguration: Match.objectLike({
        Level: 'ALL',
        IncludeExecutionData: false,
      }),
    });
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      }),
    });
  });
  it('lets only this account\'s CloudWatch alarms publish to the alarm topic (D-38)', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowCloudWatchAlarmsToPublish',
            Effect: 'Allow',
            Principal: { Service: 'cloudwatch.amazonaws.com' },
            Action: 'sns:Publish',
            Condition: {
              StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
              ArnLike: {
                'aws:SourceArn': {
                  'Fn::Join': [
                    '',
                    [
                      'arn:',
                      { Ref: 'AWS::Partition' },
                      ':cloudwatch:',
                      { Ref: 'AWS::Region' },
                      ':',
                      { Ref: 'AWS::AccountId' },
                      ':alarm:*',
                    ],
                  ],
                },
              },
            },
          }),
        ]),
      }),
    });
  });
  it('names the interpreter log group under /aws/vendedlogs/states/ and follows the removal policy (D-38)', () => {
    const { template } = synth();
    const groups = template.findResources('AWS::Logs::LogGroup');
    const [interpreter] = Object.entries(groups).filter(([id]) =>
      id.includes('InterpreterLogs'),
    );
    expect(interpreter).toBeDefined();
    const [, group] = interpreter!;
    expect(group.DeletionPolicy).toBe('Delete');
    const name = JSON.stringify(group.Properties.LogGroupName);
    expect(name).toContain('/aws/vendedlogs/states/TestStack-');
    expect(name).toContain('-interpreter-');
    expect(name).toContain('AWS::StackId');
  });
  it('retains the interpreter log group by default', () => {
    const stack = new Stack(new App(), 'RetainStack');
    new AgenticFoundation(stack, 'Workload', {
      workloadName: 'w',
      defaultModelId: MODEL_ID,
      agents: [{ name: 'report_generator', instructions: 'x' }],
    });
    const groups = Template.fromStack(stack).findResources('AWS::Logs::LogGroup');
    const interpreter = Object.entries(groups).find(([id]) =>
      id.includes('InterpreterLogs'),
    );
    expect(interpreter?.[1].DeletionPolicy).toBe('Retain');
  });
  it('restricts the scheduler role to starting the interpreter only', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Principal: { Service: 'scheduler.amazonaws.com' },
            Condition: Match.objectLike({
              StringEquals: Match.anyValue(),
            }),
          }),
        ]),
      }),
    });
  });

  it('grants InvokeHarness for workers and carries no control-plane permissions (D-10)', () => {
    const { template } = synth();
    const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('bedrock-agentcore:InvokeHarness');
    // The D-10 guard: nothing in this stack may create harnesses or state
    // machines at runtime.
    expect(policies).not.toContain('CreateHarness');
    expect(policies).not.toContain('states:CreateStateMachine');
    expect(policies).not.toContain('iam:CreateRole');
  });

  it('registers workers and wires the planner agent as the replan planner, not a worker', () => {
    const { foundation, template } = synth();
    expect(Object.keys(foundation.workflow.workerArns).sort()).toEqual([
      'report_generator',
      'web_research',
    ]);
    // PrepareRun carries the planner ARN for replan-each-run.
    const functions = template.findResources('AWS::Lambda::Function');
    const prepareRun = Object.values(functions).find((fn) =>
      JSON.stringify(fn).includes('prepare-run'),
    );
    expect(JSON.stringify(prepareRun)).toContain('PLANNER_HARNESS_ARN');
  });

  it('reserves report_chat: exposed for the API, excluded from the worker catalog', () => {
    const { foundation } = synth();
    expect(foundation.reportChat?.harnessName).toBe('report_chat');
    expect(foundation.workflow.workerArns).not.toHaveProperty('report_chat');
    expect(
      foundation.workflow.workerCatalog.map((worker) => worker.name),
    ).not.toContain('report_chat');
    // Still a first-class agent: prompt/model seeded and admin-tunable.
    expect(foundation.agents).toHaveProperty('report_chat');
  });

  it('applies workload cost-attribution tags', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      Tags: Match.arrayWith([
        Match.objectLike({ Key: 'workload', Value: 'marketing-workflow' }),
      ]),
    });
  });
});

describe('MemoryJanitor wiring', () => {
  it('creates one janitor and orders every harness after it', () => {
    const { template } = synth();
    template.resourceCountIs('Custom::AgentCoreMemoryJanitor', 1);
    template.hasResourceProperties('Custom::AgentCoreMemoryJanitor', {
      AgentNames: ['planner', 'report_chat', 'report_generator', 'web_research'],
    });
    // Every harness must depend on the janitor so CloudFormation creates
    // it after leftover memories cleared, and deletes it before the
    // janitor (which then waits for the async memory deletion to finish).
    const janitorIds = Object.keys(
      template.findResources('Custom::AgentCoreMemoryJanitor'),
    );
    const harnesses = template.findResources('AWS::BedrockAgentCore::Harness');
    for (const [, harness] of Object.entries(harnesses)) {
      const dependsOn = (harness as { DependsOn?: string[] }).DependsOn ?? [];
      expect(dependsOn).toEqual(
        expect.arrayContaining(janitorIds),
      );
    }
  });

  it('grants the janitor ListMemories only', () => {
    const { template } = synth();
    const json = JSON.stringify(template.toJSON());
    expect(json).toContain('bedrock-agentcore:ListMemories');
  });
});

function synthWithDynamic(
  overrides: {
    dynamicAgent?: Partial<HarnessConfigInput>;
    throttleRetry?: AgenticFoundationProps['throttleRetry'];
  } = {},
) {
  const app = new App();
  const stack = new Stack(app, 'TestStack');
  const foundation = new AgenticFoundation(stack, 'Workload', {
    workloadName: 'marketing-workflow',
    defaultModelId: MODEL_ID,
    agents: [
      { name: 'planner', instructions: 'Decompose research goals into plans.' },
      {
        name: 'web_research',
        instructions: 'Research the web.',
        tools: [{ type: 'agentcore_browser' }],
      },
      { name: 'report_generator', instructions: 'Assemble research briefs.' },
      {
        name: 'dynamic_agent',
        instructions: 'Base rules.',
        tools: [
          { type: 'agentcore_browser' },
          { type: 'agentcore_code_interpreter' },
        ],
        ...overrides.dynamicAgent,
      } as HarnessConfigInput,
    ],
    maxConcurrency: 3,
    removalPolicy: RemovalPolicy.DESTROY,
    ...(overrides.throttleRetry ? { throttleRetry: overrides.throttleRetry } : {}),
  });
  return { template: Template.fromStack(stack), foundation };
}

function harnessLogicalId(template: Template, name: string): string {
  const harnesses = template.findResources('AWS::BedrockAgentCore::Harness');
  const id = Object.entries(harnesses).find(
    ([, resource]) =>
      (resource as { Properties?: { HarnessName?: string } }).Properties
        ?.HarnessName === name,
  )?.[0];
  if (!id) throw new Error(`no harness named ${name}`);
  return id;
}

function handlerFunction(template: Template, name: string): unknown {
  const functions = template.findResources('AWS::Lambda::Function');
  return Object.values(functions).find((fn) =>
    JSON.stringify(fn).includes(`interpreter handler: ${name}"`),
  );
}

function interpreterDefinition(template: Template): string {
  const machines = template.findResources('AWS::StepFunctions::StateMachine');
  const interpreter = Object.values(machines).find((machine) =>
    JSON.stringify(machine).includes('Agentic plan interpreter'),
  );
  return JSON.stringify(interpreter);
}

describe('dynamic_agent reservation', () => {
  it('excludes dynamic_agent from the workers and exposes it on the foundation', () => {
    const { foundation } = synthWithDynamic();
    expect(foundation.dynamicAgent?.harnessName).toBe('dynamic_agent');
    expect(foundation.workflow.workerArns).not.toHaveProperty('dynamic_agent');
    expect(
      foundation.workflow.workerCatalog.map((worker) => worker.name),
    ).not.toContain('dynamic_agent');
    expect(foundation.workflow.dynamicAgentArn).toBe(
      foundation.dynamicAgent?.harnessArn,
    );
    expect(foundation.agents).toHaveProperty('dynamic_agent');
  });

  it('lets the interpreter invoke the dynamic_agent harness', () => {
    const { template } = synthWithDynamic();
    const harnessId = harnessLogicalId(template, 'dynamic_agent');
    const machines = template.findResources('AWS::StepFunctions::StateMachine');
    const interpreter = Object.values(machines).find((machine) =>
      JSON.stringify(machine).includes('Agentic plan interpreter'),
    ) as { Properties: { RoleArn: { 'Fn::GetAtt': [string, string] } } };
    const roleId = interpreter.Properties.RoleArn['Fn::GetAtt'][0];
    const rolePolicies = Object.values(template.findResources('AWS::IAM::Policy')).filter(
      (policy) => JSON.stringify(policy).includes(`"Ref":"${roleId}"`),
    );
    const json = JSON.stringify(rolePolicies);
    expect(json).toContain('bedrock-agentcore:InvokeHarness');
    expect(json).toContain(harnessId);
  });

  it('passes DYNAMIC_AGENT_HARNESS_ARN to PrepareRun and PrepareTaskInput only when declared', () => {
    const { template } = synthWithDynamic();
    expect(JSON.stringify(handlerFunction(template, 'prepare-run'))).toContain(
      'DYNAMIC_AGENT_HARNESS_ARN',
    );
    expect(JSON.stringify(handlerFunction(template, 'prepare-task-input'))).toContain(
      'DYNAMIC_AGENT_HARNESS_ARN',
    );
    const base = synth().template;
    expect(JSON.stringify(base.toJSON())).not.toContain('DYNAMIC_AGENT_HARNESS_ARN');
    base.resourceCountIs('AWS::BedrockAgentCore::Harness', 4);
  });

  it('covers dynamic_agent in the memory janitor', () => {
    const { template } = synthWithDynamic();
    template.hasResourceProperties('Custom::AgentCoreMemoryJanitor', {
      AgentNames: Match.arrayWith(['dynamic_agent']),
    });
  });

  it('rejects memory on dynamic_agent', () => {
    expect(() =>
      synthWithDynamic({ dynamicAgent: { memory: { enabled: true } } }),
    ).toThrow(/must not enable memory/);
  });

  it('adds full jitter and a max delay to the invoke retrier', () => {
    const definition = interpreterDefinition(synthWithDynamic().template);
    expect(definition).toContain('JitterStrategy');
    expect(definition).toContain('FULL');
    expect(definition).toContain('MaxDelaySeconds');
    expect(definition).not.toContain('ThrottlingException');
  });

  it('adds a dedicated throttle retrier when configured', () => {
    const definition = interpreterDefinition(
      synthWithDynamic({ throttleRetry: { errors: ['ThrottlingException'] } }).template,
    );
    expect(definition).toContain('ThrottlingException');
  });

  it('lets PersistArtifact list session events on task harness memories only (D-37)', () => {
    const { template } = synthWithDynamic();
    const persist = handlerFunction(template, 'persist-artifact') as {
      Properties: {
        Role: { 'Fn::GetAtt': [string, string] };
        Environment: { Variables: Record<string, unknown> };
      };
    };
    const roleId = persist.Properties.Role['Fn::GetAtt'][0];
    const statements = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy).includes(`"Ref":"${roleId}"`))
      .flatMap(
        (policy) =>
          (policy as { Properties: { PolicyDocument: { Statement: unknown[] } } }).Properties
            .PolicyDocument.Statement as Array<{ Action: string | string[]; Resource: unknown }>,
      );
    const agentcore = statements.filter((statement) =>
      JSON.stringify(statement.Action).includes('bedrock-agentcore:'),
    );
    expect(agentcore.length).toBeGreaterThan(0);
    const resources = agentcore.flatMap((statement) => {
      expect([statement.Action].flat()).toEqual(['bedrock-agentcore:ListEvents']);
      return [statement.Resource].flat();
    });
    // Every resource is a harness's service-created memory ARN: no '*'.
    for (const resource of resources) {
      expect(resource).toEqual({
        'Fn::GetAtt': [expect.any(String), 'Memory.ManagedMemoryConfiguration.Arn'],
      });
    }
    const harnesses = resources
      .map((resource) => (resource as { 'Fn::GetAtt': [string] })['Fn::GetAtt'][0])
      .sort();
    expect(harnesses).toEqual(
      ['dynamic_agent', 'report_generator', 'web_research']
        .map((name) => harnessLogicalId(template, name))
        .sort(),
    );
    expect(JSON.stringify(persist.Properties.Environment.Variables)).toContain(
      'HARNESS_MEMORY_MAP',
    );
  });

  it('carries no control-plane permissions with dynamic_agent declared (D-10)', () => {
    const { template } = synthWithDynamic();
    const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('bedrock-agentcore:InvokeHarness');
    expect(policies).not.toContain('CreateHarness');
    expect(policies).not.toContain('states:CreateStateMachine');
    expect(policies).not.toContain('iam:CreateRole');
    expect(policies).not.toContain('lambda:CreateFunction');
  });
});

describe('deck_generator and the deck job (D-39)', () => {
  function synthWithDeck(extra: Partial<HarnessConfigInput> = {}) {
    const stack = new Stack(new App(), 'DeckStack');
    const foundation = new AgenticFoundation(stack, 'Workload', {
      workloadName: 'w',
      defaultModelId: MODEL_ID,
      agents: [
        { name: 'report_generator', instructions: 'Assemble research briefs.' },
        { name: 'deck_generator', instructions: 'Turn a report into slides.', ...extra },
      ],
      removalPolicy: RemovalPolicy.DESTROY,
    });
    return { foundation, template: Template.fromStack(stack) };
  }

  function deckJobPolicy(template: Template): string {
    const policies = template.findResources('AWS::IAM::Policy');
    const entry = Object.entries(policies).find(([id]) => id.startsWith('WorkloadDeckJobFn'));
    expect(entry).toBeDefined();
    return JSON.stringify(entry![1]);
  }

  it('reserves deck_generator: exposed, seeded, excluded from the worker catalog', () => {
    const { foundation } = synthWithDeck();
    expect(foundation.deckGenerator?.harnessName).toBe('deck_generator');
    expect(foundation.workflow.workerArns).not.toHaveProperty('deck_generator');
    expect(foundation.workflow.workerCatalog.map((worker) => worker.name)).not.toContain(
      'deck_generator',
    );
    expect(foundation.agents).toHaveProperty('deck_generator');
    expect(foundation.deckJob).toBeDefined();
  });

  it('creates the deck job with no async retries, the harness ARN and bounded logs', () => {
    const { template } = synthWithDeck();
    template.hasResourceProperties('AWS::Lambda::Function', {
      Description: Match.stringLikeRegexp('report version → slide deck'),
      Timeout: 600,
      MemorySize: 1024,
      TracingConfig: { Mode: 'Active' },
      Environment: {
        Variables: Match.objectLike({
          DECK_HARNESS_ARN: Match.anyValue(),
          TABLE_NAME: Match.anyValue(),
          BUCKET_NAME: Match.anyValue(),
        }),
      },
    });
    template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      MaximumRetryAttempts: 0,
    });
  });

  it('scopes the deck job to report reads, deck writes and the one deck harness (D10)', () => {
    const { template } = synthWithDeck();
    const policy = deckJobPolicy(template);
    expect(policy).toContain('/artifacts/*/report*.md');
    expect(policy).toContain('/artifacts/*/deck.v*');
    expect(policy).toContain('bedrock-agentcore:InvokeHarness');
    expect(policy).toContain('bedrock-agentcore:InvokeAgentRuntime');
    // Writes only under the deck pattern: no bucket-wide PutObject.
    const statements = (
      JSON.parse(policy) as {
        Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[]; Resource: unknown }> } };
      }
    ).Properties.PolicyDocument.Statement;
    const putStatements = statements.filter((statement) =>
      ([] as string[]).concat(statement.Action).some((action) => action.startsWith('s3:Put')),
    );
    expect(putStatements.length).toBeGreaterThan(0);
    for (const statement of putStatements) {
      expect(JSON.stringify(statement.Resource)).toContain('/artifacts/*/deck.v*');
    }
    // The harness grant names only the deck harness.
    const harnessStatement = statements.find((statement) =>
      ([] as string[]).concat(statement.Action).includes('bedrock-agentcore:InvokeHarness'),
    );
    expect(JSON.stringify(harnessStatement?.Resource)).toContain('Agentdeckgenerator');
    expect(JSON.stringify(harnessStatement?.Resource)).not.toContain('Agentreportgenerator');
    // No control plane.
    expect(policy).not.toContain('bedrock-agentcore-control');
    expect(policy).not.toContain('CreateHarness');
    expect(policy).not.toContain('iam:PassRole');
  });

  it('creates no deck job without a deck_generator agent', () => {
    const { foundation, template } = synth();
    expect(foundation.deckGenerator).toBeUndefined();
    expect(foundation.deckJob).toBeUndefined();
    const functions = JSON.stringify(template.findResources('AWS::Lambda::Function'));
    expect(functions).not.toContain('slide deck');
  });

  function themeSeed(template: Template): Record<string, unknown> | undefined {
    const resources = template.findResources('Custom::AWS');
    const entry = Object.entries(resources).find(([id]) => id.startsWith('WorkloadDeckThemeSeed'));
    return entry?.[1] as Record<string, unknown> | undefined;
  }

  it('seeds an empty theme by default so removing a theme restores the default look', () => {
    const { template } = synthWithDeck();
    const seed = JSON.stringify(themeSeed(template));
    expect(seed).toContain('DECK_THEME');
    expect(seed).toContain('{\\\"S\\\":\\\"{}\\\"}');
  });

  it('seeds the workload theme and rejects an invalid one at synth', () => {
    const stack = new Stack(new App(), 'Themed');
    new AgenticFoundation(stack, 'Workload', {
      workloadName: 'w',
      defaultModelId: MODEL_ID,
      agents: [
        { name: 'report_generator', instructions: 'brief' },
        { name: 'deck_generator', instructions: 'slides' },
      ],
      deckTheme: { fontFace: 'Arial', colors: { primary: '5B0E2D' } },
    });
    expect(JSON.stringify(themeSeed(Template.fromStack(stack)))).toContain('5B0E2D');
    expect(
      () =>
        new AgenticFoundation(new Stack(new App(), 'Bad'), 'Workload', {
          workloadName: 'w',
          defaultModelId: MODEL_ID,
          agents: [
            { name: 'report_generator', instructions: 'brief' },
            { name: 'deck_generator', instructions: 'slides' },
          ],
          deckTheme: { colors: { primary: 'red' } },
        }),
    ).toThrow(/deckTheme is invalid:\n  colors\.primary/);
  });

  it('warns when a theme is set without a deck_generator', () => {
    const stack = new Stack(new App(), 'NoDeck');
    new AgenticFoundation(stack, 'Workload', {
      workloadName: 'w',
      defaultModelId: MODEL_ID,
      agents: [{ name: 'report_generator', instructions: 'brief' }],
      deckTheme: { fontFace: 'Arial' },
    });
    Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('deckTheme is set but no "deck_generator"'));
    expect(themeSeed(Template.fromStack(stack))).toBeUndefined();
  });

  it('rejects a deck_generator that declares tools', () => {
    expect(() => synthWithDeck({ tools: [{ type: 'agentcore_browser' }] })).toThrow(
      'agent "deck_generator" must declare no tools',
    );
  });
});
