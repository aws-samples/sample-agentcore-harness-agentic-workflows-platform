#!/usr/bin/env node
import { App, Aspects, RemovalPolicy } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { MarketingWorkflowStack } from '../lib/marketing-workflow-stack';

const app = new App();
// cdk-nag AwsSolutions rules on every synth; reports land in
// cdk.out/AwsSolutions-*-NagReport.csv. Intentional patterns carry
// path-scoped suppressions in lib/nag-suppressions.ts (D-38).
Aspects.of(app).add(new AwsSolutionsChecks());

const modelId =
  (app.node.tryGetContext('modelId') as string | undefined) ??
  process.env.MARKETING_MODEL_ID;
if (!modelId) {
  throw new Error(
    'Model id required: pass -c modelId=<ap-southeast-2 inference profile> ' +
      '(or MARKETING_MODEL_ID env). List candidates with `aws bedrock ' +
      'list-inference-profiles`; nothing is guessed for you.',
  );
}

// Optional complexity tiers for per-task model assignment (D-18). When at
// least one is provided, the planner is offered a model menu and may set
// modelOverride per task; with neither, per-task selection stays off and
// every task uses its worker's default model.
const fastModelId =
  (app.node.tryGetContext('fastModelId') as string | undefined) ??
  process.env.MARKETING_FAST_MODEL_ID;
const deepModelId =
  (app.node.tryGetContext('deepModelId') as string | undefined) ??
  process.env.MARKETING_DEEP_MODEL_ID;
const chatModelId =
  (app.node.tryGetContext('chatModelId') as string | undefined) ??
  process.env.MARKETING_CHAT_MODEL_ID ??
  fastModelId;
const modelCatalog =
  fastModelId || deepModelId
    ? [
        ...(fastModelId
          ? [
              {
                modelId: fastModelId,
                description:
                  'fast/low-cost — simple extraction, lookups, single-source summaries',
              },
            ]
          : []),
        {
          modelId,
          description:
            'balanced (worker default) — standard research and analysis tasks',
        },
        ...(deepModelId
          ? [
              {
                modelId: deepModelId,
                description:
                  'most capable — deep multi-source synthesis, quantitative reasoning, ambiguous scoping',
              },
            ]
          : []),
      ]
    : undefined;

// Test/dev accounts pass -c removalPolicy=destroy so `cdk destroy` cleans up
// stateful resources; production keeps the RETAIN default.
const destroyOnRemove =
  (app.node.tryGetContext('removalPolicy') as string | undefined) === 'destroy';

// Region is an explicit deploy-time decision, like modelId (D-10/D-28):
// `-c region=us-west-2` beats everything. Do NOT lean on exporting
// CDK_DEFAULT_REGION — the CDK CLI overwrites it with the region it
// resolves from your profile (live finding: a deploy intended for
// us-west-2 silently landed in the profile's default region).
const region =
  (app.node.tryGetContext('region') as string | undefined) ??
  process.env.CDK_DEFAULT_REGION ??
  'ap-southeast-2';
// Optional: -c stackName=<name> when the same account already hosts this
// stack in another region. CloudFront resources (OriginAccessControl) are
// global and their generated names derive from the stack name, so two
// same-named stacks in one account collide with "already exists".
const stackName =
  (app.node.tryGetContext('stackName') as string | undefined) ??
  'MarketingWorkflow';
new MarketingWorkflowStack(app, stackName, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region,
  },
  defaultModelId: modelId,
  ...(modelCatalog ? { modelCatalog } : {}),
  // Plan quality drives every downstream task: run the planner on the
  // deep-tier model whenever one is provided.
  ...(deepModelId ? { plannerModelId: deepModelId } : {}),
  // Report chat is a light grounded-answer task: `-c chatModelId=…` pins it
  // explicitly; otherwise it follows the fast tier when one is provided.
  ...(chatModelId ? { chatModelId } : {}),
  // Optional: -c alarmEmail=<address> subscribes to the workload alarms.
  ...((app.node.tryGetContext('alarmEmail') as string | undefined)
    ? { alarmEmail: app.node.tryGetContext('alarmEmail') as string }
    : {}),
  ...(destroyOnRemove ? { removalPolicy: RemovalPolicy.DESTROY } : {}),
  // Optional: -c deckThemeFile=<path> brands the slide decks (font, colours,
  // logo). See docs/slide-decks.md.
  ...((app.node.tryGetContext('deckThemeFile') as string | undefined)
    ? { deckThemeFile: app.node.tryGetContext('deckThemeFile') as string }
    : {}),
  // Optional: -c workloadFile=<path> deploys an alternative agent manifest
  // (same agent names, different prompts) instead of workload.yaml.
  ...((app.node.tryGetContext('workloadFile') as string | undefined)
    ? { workloadFile: app.node.tryGetContext('workloadFile') as string }
    : {}),
  // Optional: -c workloadName=<name> for a second stack in the same account
  // (the CloudWatch dashboard name derives from it and is account-global).
  ...((app.node.tryGetContext('workloadName') as string | undefined)
    ? { workloadName: app.node.tryGetContext('workloadName') as string }
    : {}),
});
