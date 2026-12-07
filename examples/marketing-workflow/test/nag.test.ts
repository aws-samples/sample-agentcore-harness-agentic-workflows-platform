import { App, Aspects, RemovalPolicy } from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { describe, expect, it } from 'vitest';
import { MarketingWorkflowStack } from '../lib/marketing-workflow-stack';
const MODEL_ID = 'apac.anthropic.claude-sonnet-test';
function nagFindings(deployWebapp?: boolean) {
  const app = new App();
  const stack = new MarketingWorkflowStack(app, 'MarketingWorkflowNagTest', {
    defaultModelId: MODEL_ID,
    removalPolicy: RemovalPolicy.DESTROY,
    ...(deployWebapp === undefined ? {} : { deployWebapp }),
    env: { account: '123456789012', region: 'ap-southeast-2' },
  });
  Aspects.of(stack).add(new AwsSolutionsChecks());
  const annotations = Annotations.fromStack(stack);
  const rule = Match.stringLikeRegexp('AwsSolutions-.*');
  return {
    errors: annotations.findError('*', rule),
    warnings: annotations.findWarning('*', rule),
  };
}
// Every AwsSolutions finding is either fixed or carries a documented,
// path-scoped suppression (lib/nag-suppressions.ts, D-38).
describe('cdk-nag AwsSolutions', () => {
  it('reports no unsuppressed findings without the webapp', () => {
    const { errors, warnings } = nagFindings(false);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });
  it('reports no unsuppressed findings with the default webapp hosting', () => {
    const { errors, warnings } = nagFindings();
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });
});
