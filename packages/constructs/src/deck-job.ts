/**
 * DeckJob — the GenerateDeck Lambda (D-39): one report version → a .pptx.
 *
 * Created by AgenticFoundation when the workload declares the reserved
 * `deck_generator` agent. The API router async-invokes it (202 + poll); a
 * later phase can invoke it from the interpreter after the report step,
 * which is why it lives with the foundation rather than the API.
 *
 * IAM posture (D10): DynamoDB on the workload table, S3 read of report
 * artifacts and put of deck artifacts only, InvokeHarness on the ONE deck
 * harness. No control-plane permissions.
 */
import * as path from 'node:path';
import { Duration } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { handlersRoot } from './agentic-workflow';
import { HarnessAgent } from './harness-agent';

export interface DeckJobProps {
  readonly table: dynamodb.ITable;
  readonly artifactsBucket: s3.IBucket;
  /** The reserved deck_generator harness. */
  readonly agent: HarnessAgent;
}

/** S3 key patterns the job may read and write (artifacts/<wf>/<run>/…). */
export const DECK_JOB_READ_PATTERN = 'artifacts/*/report*.md';
export const DECK_JOB_WRITE_PATTERN = 'artifacts/*/deck.v*';

export class DeckJob extends Construct {
  public readonly function: lambda.Function;

  constructor(scope: Construct, id: string, props: DeckJobProps) {
    super(scope, id);
    this.function = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(handlersRoot(), 'generate-deck')),
      // One or two harness turns (a repair) plus rendering; a deck outline
      // is a long generation, so leave room under the 15-minute Lambda cap
      // and well under the 15-minute stale window the API applies.
      timeout: Duration.minutes(10),
      // pptxgenjs + jszip assemble the zip in memory.
      memorySize: 1024,
      // Async invokes retry twice by default; a retried job would bill a
      // second generation. Users retry from the UI instead, and every
      // record write is conditional on the job id.
      retryAttempts: 0,
      environment: {
        TABLE_NAME: props.table.tableName,
        BUCKET_NAME: props.artifactsBucket.bucketName,
        DECK_HARNESS_ARN: props.agent.harnessArn,
      },
      description: 'Agentic platform: report version → slide deck (deck_generator harness + pptxgenjs)',
      // Sampled trace context for the harness invocation (GenAI Observability).
      tracing: lambda.Tracing.ACTIVE,
      // Bounded retention (WA review: default is never-expire).
      logRetention: logs.RetentionDays.THREE_MONTHS,
    });
    props.table.grantReadWriteData(this.function);
    props.artifactsBucket.grantRead(this.function, DECK_JOB_READ_PATTERN);
    props.artifactsBucket.grantPut(this.function, DECK_JOB_WRITE_PATTERN);
    props.agent.grantInvoke(this.function);
  }

  /** Let a caller (the API router) start deck jobs. */
  public grantInvoke(grantee: iam.IGrantable): iam.Grant {
    return this.function.grantInvoke(grantee);
  }
}
