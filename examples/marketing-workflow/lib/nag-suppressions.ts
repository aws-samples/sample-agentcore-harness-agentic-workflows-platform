/**
 * cdk-nag AwsSolutions suppressions for the marketing-workflow stack (D-38).
 *
 * Policy: every entry is scoped to a resource path (never the whole stack),
 * every IAM4/IAM5 entry names the exact finding it accepts via `appliesTo`,
 * and every reason says why the pattern is intentional. Paths are resolved
 * with addResourceSuppressionsByPath, which throws when a path drifts, and
 * repeated resource families throw when they match nothing, so a renamed
 * construct fails synth instead of silently dropping its suppression.
 */
import { CfnResource, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NagSuppressions, type NagPackSuppression } from 'cdk-nag';

type AppliesTo = NonNullable<NagPackSuppression['appliesTo']>[number];

/** cdk-nag regex form ('/pattern/flags'); it calls regex.test, so no g flag. */
function rx(pattern: RegExp): AppliesTo {
  if (pattern.global) {
    throw new Error(`nag appliesTo regex must not use the g flag: ${pattern}`);
  }
  return { regex: pattern.toString() };
}

// ── Shared appliesTo patterns ──────────────────────────────────────────
// Region/account segments accept a literal value or the rendered pseudo
// parameter (<AWS::Region>, <AWS::AccountId>), so concrete-account and
// env-agnostic synths (no CDK_DEFAULT_ACCOUNT) both match. The tokens
// contain colons, so a plain [^:]* segment would not match them.
const REGION = String.raw`(?:[a-z0-9-]+|<AWS::Region>)`;
const ACCOUNT = String.raw`(?:\d{12}|<AWS::AccountId>)`;
const LAMBDA_QUALIFIER = rx(/^Resource::<[A-Za-z0-9]+\.Arn>:\*$/);
const HARNESS_ENDPOINTS = rx(/^Resource::<WorkloadAgent[A-Za-z0-9]+\.Arn>\/\*$/);
const S3_ACTION_GROUPS = [
  'Action::s3:GetObject*',
  'Action::s3:GetBucket*',
  'Action::s3:List*',
  'Action::s3:DeleteObject*',
  'Action::s3:Abort*',
];
const LAMBDA_BASIC_EXECUTION =
  'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole';

const L1_PLATFORM_REASON =
  'Pinned to supported runtimes (Node.js 22.x, Python 3.13); a runtime upgrade changes runtime behavior and ships as its own live-verified change.';
const L1_CDK_REASON =
  'Runtime is chosen by aws-cdk-lib for this CDK-managed function.';

export function applyNagSuppressions(stack: Stack): void {
  const P = stack.node.path;
  const byPath = (path: string | string[], suppressions: NagPackSuppression[]) =>
    NagSuppressions.addResourceSuppressionsByPath(
      stack,
      (Array.isArray(path) ? path : [path]).map((p) => `${P}/${p}`),
      suppressions,
    );
  /** Full paths of CfnResources whose stack-relative path matches `re`. */
  const family = (
    name: string,
    re: RegExp,
    filter: (node: CfnResource) => boolean = () => true,
  ): string[] => {
    const found = stack.node
      .findAll()
      .filter(
        (node): node is CfnResource =>
          CfnResource.isCfnResource(node) &&
          re.test(node.node.path.slice(P.length + 1)) &&
          filter(node),
      )
      .map((node) => node.node.path);
    if (found.length === 0) {
      throw new Error(`cdk-nag suppression family "${name}" matched no resources (${re})`);
    }
    return found;
  };
  const familyByPath = (paths: string[], suppressions: NagPackSuppression[]) =>
    NagSuppressions.addResourceSuppressionsByPath(stack, paths, suppressions);

  // ── Harness execution roles (HarnessAgent) ────────────────────────────
  familyByPath(
    family('harness roles', /^Workload\/Agent-[^/]+\/ExecutionRole\/DefaultPolicy\/Resource$/),
    [
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: ['Resource::*'],
        reason:
          'X-Ray trace/sampling actions and cloudwatch:PutMetricData have no resource-level permissions (PutMetricData is conditioned to the bedrock-agentcore namespace); browser and code-interpreter sessions use service-generated ids (D-27, D-38).',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [
          rx(
            new RegExp(
              String.raw`^Resource::arn:<AWS::Partition>:logs:${REGION}:${ACCOUNT}:log-group:\/aws\/bedrock-agentcore\/runtimes\/\*(:log-stream:\*)?$`,
            ),
          ),
        ],
        reason:
          'AgentCore Runtime creates its log group under a service-generated name below this prefix (D-27).',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [
          rx(new RegExp(String.raw`^Resource::arn:<AWS::Partition>:bedrock-agentcore:${REGION}:${ACCOUNT}:memory\/[A-Za-z0-9_]+-\*$`)),
        ],
        reason:
          "The service auto-creates this harness's memory as <harnessName>-<suffix>; scoped to this harness's prefix (D-13).",
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [rx(/^Resource::<[A-Za-z0-9]+\.GatewayArn>\/\*$/)],
        reason: "InvokeGateway on the workload gateway's targets.",
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [
          rx(new RegExp(String.raw`^Resource::arn:<AWS::Partition>:bedrock:${REGION}:${ACCOUNT}:(application-)?inference-profile\/\*$`)),
          // Region is this region, * or empty: cross-region and global profiles.
          rx(new RegExp(String.raw`^Resource::arn:<AWS::Partition>:bedrock:(?:${REGION}|\*)?::foundation-model\/\*$`)),
        ],
        reason:
          'Models are chosen at runtime from the admin-editable catalog (D-19/D-20) and cross-region/global profiles route to foundation models in other regions; scoped to this account\'s profiles in this region, with cross-region model access conditioned on bedrock:InferenceProfileArn (D-38).',
      },
    ],
  );

  // ── Platform Lambda roles (workflow steps + API) ──────────────────────
  familyByPath(
    family(
      'platform lambda policies',
      /^(Workload\/Workflow\/[A-Za-z]+Fn|Workload\/DeckJob\/Fn|Api\/(PlannerJobFn|RouterFn|ChatStreamFn))\/ServiceRole\/DefaultPolicy\/Resource$/,
    ),
    [
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: ['Resource::*'],
        reason:
          'X-Ray active tracing (xray:PutTraceSegments/PutTelemetryRecords have no resource-level permissions); on the router also bedrock:ListFoundationModels (no resource type) and ListInferenceProfiles (read-only list kept on * rather than narrowed to profile ARNs) for D-20 model-id verification (D-38).',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: ['Action::kms:GenerateDataKey*', 'Action::kms:ReEncrypt*'],
        reason: 'CDK grant on the single workload CMK; the resource is that one key.',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: S3_ACTION_GROUPS,
        reason: 'CDK grantRead/grantReadWrite action groups on the single artifacts bucket.',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [rx(/^Resource::<[A-Za-z0-9]+Table[A-Za-z0-9]*\.Arn>\/index\/\*$/)],
        reason: 'GSI queries on the single workload table.',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [rx(/^Resource::<[A-Za-z0-9]+Artifacts[A-Za-z0-9]*\.Arn>\/\*$/)],
        reason: 'Objects in the single artifacts bucket.',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [
          rx(/^Resource::<[A-Za-z0-9]+Artifacts[A-Za-z0-9]*\.Arn>\/artifacts\/\*\/(report\*\.md|deck\.v\*)$/),
        ],
        reason:
          'Deck job (D-39): reads report versions and writes deck files only, under artifacts/<workflow>/<run>/ in the single artifacts bucket.',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [HARNESS_ENDPOINTS],
        reason:
          'Harness endpoints of named harnesses (InvokeHarness authorizes on harness/* too, D-12).',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [LAMBDA_QUALIFIER],
        reason: 'grantInvoke covers versions/aliases of one named function.',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [rx(new RegExp(String.raw`^Resource::arn:<AWS::Partition>:states:${REGION}:${ACCOUNT}:execution:.+:\*$`))],
        reason:
          'DescribeExecution on executions of the one interpreter state machine (D-15 reconciliation).',
      },
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [
          rx(new RegExp(String.raw`^Resource::arn:<AWS::Partition>:scheduler:${REGION}:${ACCOUNT}:schedule\/<[A-Za-z0-9]+>\/\*$`)),
        ],
        reason: "Schedules inside the workload's own schedule group.",
      },
    ],
  );

  // ── Interpreter state machine role ────────────────────────────────────
  byPath('Workload/Workflow/Interpreter/Role/DefaultPolicy/Resource', [
    {
      id: 'AwsSolutions-IAM5',
      appliesTo: ['Resource::*'],
      reason:
        'X-Ray tracing and the CloudWatch Logs vended-delivery APIs Step Functions logging requires (logs:CreateLogDelivery etc. have no resource-level permissions).',
    },
    {
      id: 'AwsSolutions-IAM5',
      appliesTo: [LAMBDA_QUALIFIER],
      reason: 'grantInvoke covers versions/aliases of the named workflow step functions.',
    },
    {
      id: 'AwsSolutions-IAM5',
      appliesTo: [HARNESS_ENDPOINTS],
      reason:
        'Harness endpoints of the registered worker harnesses (InvokeHarness authorizes on harness/* too, D-12).',
    },
  ]);

  // ── Config seeds (AwsCustomResource UpdateItem) ───────────────────────
  familyByPath(
    family(
      'config seed policies',
      /^Workload\/(AgentConfigSeed-[^/]+|WorkerCatalogSeed|DeckThemeSeed)\/CustomResourcePolicy\/Resource$/,
    ),
    [
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: ['Action::kms:GenerateDataKey*'],
        reason:
          'AwsCustomResource UpdateItem on the CMK-encrypted table; the resource is the one workload key.',
      },
    ],
  );

  // ── Gateway + tool Lambdas ────────────────────────────────────────────
  byPath('Gateway/ServiceRole/DefaultPolicy/Resource', [
    {
      id: 'AwsSolutions-IAM5',
      appliesTo: [
        rx(
          new RegExp(
            String.raw`^Resource::arn:<AWS::Partition>:bedrock-agentcore:${REGION}:${ACCOUNT}:workload-identity-directory\/default\/workload-identity\/[A-Za-z0-9_-]+-\*$`,
          ),
        ),
      ],
      reason: 'Gateway workload identity, whose name carries a service-generated suffix.',
    },
    {
      id: 'AwsSolutions-IAM5',
      appliesTo: [
        rx(new RegExp(String.raw`^Resource::arn:<AWS::Partition>:secretsmanager:${REGION}:${ACCOUNT}:secret:bedrock-agentcore-identity!\*$`)),
      ],
      reason: 'AgentCore Identity token-vault secrets for this account.',
    },
    {
      id: 'AwsSolutions-IAM5',
      appliesTo: [LAMBDA_QUALIFIER],
      reason: 'The gateway invokes the named tool functions (versions/aliases).',
    },
  ]);
  byPath(
    ['NewsSearchFn/ServiceRole/DefaultPolicy/Resource', 'SocialSearchFn/ServiceRole/DefaultPolicy/Resource'],
    [
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [
          rx(new RegExp(String.raw`^Resource::arn:<AWS::Partition>:secretsmanager:${REGION}:${ACCOUNT}:secret:marketing-workflow\/[a-z0-9-]+-\*$`)),
        ],
        reason:
          'Exactly one named secret; Secrets Manager appends a random 6-character suffix to the ARN.',
      },
    ],
  );

  // ── Memory janitor + CDK-managed singletons ───────────────────────────
  byPath('Workload/MemoryJanitor/IsComplete/ServiceRole/DefaultPolicy/Resource', [
    {
      id: 'AwsSolutions-IAM5',
      appliesTo: ['Resource::*'],
      reason:
        'bedrock-agentcore:ListMemories is a list action with no resource-level support; read-only, runs on stack deletion (D-38).',
    },
  ]);
  familyByPath(
    family(
      'memory janitor provider policies',
      /^Workload\/MemoryJanitor\/Provider\/(framework-(onEvent|isComplete|onTimeout)\/ServiceRole|waiter-state-machine\/Role)\/DefaultPolicy\/Resource$/,
    ),
    [
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [LAMBDA_QUALIFIER],
        reason: 'CDK custom-resources Provider framework invoking its own handlers.',
      },
    ],
  );
  byPath('Workload/MemoryJanitor/Provider/waiter-state-machine/Resource', [
    {
      id: 'AwsSolutions-SF1',
      reason:
        'CDK Provider waiter that only polls memory deletion during stack teardown; logging is not configurable on the Provider.',
    },
    {
      id: 'AwsSolutions-SF2',
      reason:
        'CDK Provider waiter that only polls memory deletion during stack teardown; X-Ray is not configurable on the Provider.',
    },
  ]);
  byPath('LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8a/ServiceRole/DefaultPolicy/Resource', [
    {
      id: 'AwsSolutions-IAM5',
      appliesTo: ['Resource::*'],
      reason: 'CDK-managed LogRetention singleton sets retention on log groups created at runtime.',
    },
  ]);

  // ── Lambda managed policy + runtimes ──────────────────────────────────
  familyByPath(
    family(
      'lambda service roles',
      /\/ServiceRole\/Resource$/,
      (node) =>
        node instanceof iam.CfnRole &&
        JSON.stringify(stack.resolve(node.managedPolicyArns) ?? []).includes(
          'AWSLambdaBasicExecutionRole',
        ),
    ),
    [
      {
        id: 'AwsSolutions-IAM4',
        appliesTo: [LAMBDA_BASIC_EXECUTION],
        reason: 'CDK default Lambda logging policy (CloudWatch Logs only).',
      },
    ],
  );
  const isFunction = (node: CfnResource) => node instanceof lambda.CfnFunction;
  familyByPath(
    family(
      'platform functions',
      /^(NewsSearchFn|SocialSearchFn|CurrencyRatesFn|Api\/(PlannerJobFn|RouterFn|ChatStreamFn)|Workload\/Workflow\/[A-Za-z]+Fn|Workload\/DeckJob\/Fn|Workload\/MemoryJanitor\/(OnEvent|IsComplete))\/Resource$/,
      isFunction,
    ),
    [{ id: 'AwsSolutions-L1', reason: L1_PLATFORM_REASON }],
  );
  familyByPath(
    family(
      'cdk-managed functions',
      /^(AWS679f53fac002430cb0da5b7982bd2287|Workload\/MemoryJanitor\/Provider\/framework-[A-Za-z]+)\/Resource$/,
      isFunction,
    ),
    [{ id: 'AwsSolutions-L1', reason: L1_CDK_REASON }],
  );

  // ── Data stores, queue, user pool ─────────────────────────────────────
  byPath('Workload/Artifacts/Resource', [
    {
      id: 'AwsSolutions-S1',
      reason:
        'S3 server access logging needs a dedicated log bucket and the @aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy feature flag (without it CDK requires an ACL log bucket); the bucket is KMS-encrypted, private, TLS-only and versioned, and the audit trail (server access logs or CloudTrail data events) is the WA SEC-L3 pre-production decision.',
    },
  ]);
  byPath('Workload/Scheduler/Dlq/Resource', [
    { id: 'AwsSolutions-SQS3', reason: "This queue is the scheduler's dead-letter queue." },
  ]);
  byPath('Api/Users/Resource', [
    {
      id: 'AwsSolutions-COG1',
      reason:
        '12-character minimum with upper, lower and digit (WA review); symbols are not required, following NIST SP 800-63B guidance against composition rules, and adding them would change sign-in rules for admin-created users.',
    },
    { id: 'AwsSolutions-COG2', reason: 'MFA is the WA SEC-M3 production item.' },
    {
      id: 'AwsSolutions-COG8',
      reason: 'Cognito Plus/threat protection is the WA SEC-M3 production item (cost).',
    },
  ]);

  // ── Webapp hosting (only when the SPA was built and deployed) ─────────
  if (stack.node.tryFindChild('WebApp')) {
    byPath('WebAppBucket/Resource', [
      {
        id: 'AwsSolutions-S1',
        reason: 'Holds only the public SPA build, read solely by CloudFront through OAC.',
      },
    ]);
    byPath('WebApp/Resource', [
      {
        id: 'AwsSolutions-CFR1',
        reason: 'Global authenticated audience; no geo restriction requirement.',
      },
      {
        id: 'AwsSolutions-CFR2',
        reason: 'WAF on CloudFront is WA review item 1 (High), a documented production prerequisite.',
      },
      {
        id: 'AwsSolutions-CFR3',
        reason:
          'CloudFront standard logging requires an ACL-enabled log bucket; viewer access logging is part of the WA SEC-L3 audit decision.',
      },
      {
        id: 'AwsSolutions-CFR4',
        reason:
          'Uses the default *.cloudfront.net certificate, whose minimum TLS version CloudFront fixes; set TLSv1.2_2021 with a custom domain certificate.',
      },
    ]);
    const bucketDeployment = 'Custom::CDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C';
    byPath(`${bucketDeployment}/Resource`, [{ id: 'AwsSolutions-L1', reason: L1_CDK_REASON }]);
    byPath(`${bucketDeployment}/ServiceRole/DefaultPolicy/Resource`, [
      {
        id: 'AwsSolutions-IAM5',
        appliesTo: [
          'Resource::*',
          ...S3_ACTION_GROUPS,
          rx(/^Resource::arn:<AWS::Partition>:s3:::cdk-[a-z0-9]+-assets-[^/]+\/\*$/),
          rx(/^Resource::<WebAppBucket[A-Za-z0-9]+\.Arn>\/\*$/),
        ],
        reason:
          'CDK BucketDeployment copies the SPA from the CDK assets bucket to the site bucket and invalidates the distribution (CloudFront invalidation has no resource-level permissions).',
      },
    ]);
  }
}
