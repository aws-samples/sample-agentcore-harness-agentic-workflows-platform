# Technical guide

The deep-dive companion to the [README](../README.md). Read this when you're past the quick start and want to understand how the platform is put together, tune agents and tools, build your own workload, or operate a deployment.

Contents:

- [How a run works, in full](#how-a-run-works-in-full)
- [Platform vs. workload](#platform-vs-workload)
- [Workload config: the agent manifest](#workload-config-the-agent-manifest)
- [Tool config: platform catalog, per-workload gateway](#tool-config-platform-catalog-per-workload-gateway)
- [How the planner works](#how-the-planner-works)
- [Dynamic agents](#dynamic-agents)
- [Runtime configuration (Settings)](#runtime-configuration-settings)
- [Edit or add workers](#edit-or-add-workers)
- [Add a tool](#add-a-tool): Lambda functions, MCP servers, and managed knowledge bases
- [Building your own workload](#building-your-own-workload)
- [Repository layout](#repository-layout)
- [Cost tagging and observability](#cost-tagging-and-observability)
- [Security posture](#security-posture)

## How a run works, in full

The README's steps, with the platform mechanics filled in:

1. A signed-in user submits a goal. Drafting is an **async job** — the API returns `202` and the app polls until the planner harness finishes the task graph. The plan may define [dynamic agents](#dynamic-agents) for steps no deployed worker covers.
2. The user reviews and edits the draft — per task: prompt, worker (dropdown), allowed tools (multiselect of that worker's tools), and model; per dynamic agent: description, base agent, model, tools, and prompt — then saves it as a versioned workflow.
3. A run starts via "run now" or an EventBridge Scheduler schedule. Both paths start the same Step Functions state machine; a **stale-plan guard** re-validates the saved plan against the current worker/model catalogs first (a renamed or removed worker produces an actionable 422, not a mid-run failure).
4. The interpreter executes the plan in dependency waves. Within a wave, independent tasks fan out in parallel (Map state) straight to worker harnesses using the native `invokeHarness` service integration — no Lambda shim around agent calls. A task on a dynamic or catalog agent goes to the shared `dynamic_agent` harness with that agent's composed prompt and model as per-invocation overrides.
5. Workers call tools through the AgentCore Gateway (MCP); API keys stay in Secrets Manager, never visible to agents.
6. Every task output is persisted to S3, with a task record (status, timing, token usage, and `toolCalls`: the tools the task's session called) in DynamoDB. Dependent tasks receive their dependencies' outputs inlined into their prompts (budgeted per dependency and per prompt).
7. A report harness assembles all task outputs into the final artifact. Failed tasks are recorded, their dependents are skipped with a reason, and the report explicitly notes the gaps — partial results beat total failure.

Two plan modes: `static` (default — scheduled runs execute the reviewed, versioned plan) and `replan-each-run` (the planner re-runs at execution time, starting from the latest saved plan and changing only what it must, D-36). Failure handling is policy-driven per workflow: `contain` (default), `fail-fast`, or `retry-run` (≤3 attempts).

**Architecture diagram**: the editable source is [`architecture.drawio`](architecture.drawio) — open it with [draw.io](https://app.diagrams.net) or the Draw.io VS Code extension, and re-export [`architecture.svg`](architecture.svg) after changes.

## Platform vs. workload

The platform is written once; each workload is stamped out from it via configuration. Three things are constant across every workload: the plan-interpreter state machine (one deployed instance runs every plan), the plan-document contract, and the API surface. Everything else is data.

**Platform core components** (shared, in `packages/`):

| Component | Package | Role |
|---|---|---|
| `AgenticFoundation` | constructs | One-call workload provisioning: KMS key, DynamoDB table, artifact bucket, agents, interpreter, scheduler, observability, config seeding |
| `HarnessAgent` | constructs | An AgentCore harness from a typed config: least-privilege execution role, memory posture, model + token limits, per-agent cost tag |
| `AgenticWorkflow` | constructs | The Step Functions plan interpreter: dependency waves, parallel fan-out, failure containment, report assembly |
| `GatewayToolTarget` / `GatewayMcpServerTarget` | constructs | Register a Lambda executor or a federated hosted MCP server as a gateway tool, with scoped IAM and secret wiring |
| `WorkflowScheduler` / `ObservabilityPack` | constructs | EventBridge Scheduler group + fixed role; CloudWatch dashboard, alarms, DLQ |
| Plan schema | plan-schema | Zod contracts shared by synth, backend, and frontend: harness configs, plan document v1, run/task records, wave computation |
| `AgenticApi` | api | HTTP API + Cognito, router Lambda, async planner-job Lambda, artifact presigning |
| Tool catalog | tools, tools-py | Executor implementations any workload can register: `news_search`, `social_search`, `patent_search`, Python `currency_rates` |
| Web app | webapp | React SPA: workflows, plan editor, runs, artifacts, Settings |

**Workload components** (one per business use case, in `examples/<name>/` or your own repo):

| Concern | What the workload provides |
|---|---|
| Stack composition | A `Stack` wiring the platform constructs together (e.g. `MarketingWorkflowStack`) |
| Agent roster | `workload.yaml` (or TS configs): instructions, tools, memory, limits, thinking effort per agent. Four names are reserved and never become workers: `planner` (the planning harness), `report_chat` (grounded Q&A + section edits over a finished report, served by `POST /runs/{runId}/chat`), `dynamic_agent` (the shared harness that runs planner-defined dynamic agents; memory forbidden; omit it to disable the feature) and `deck_generator` (turns one report version into a slide deck outline for the deck job; tools forbidden; omit it to hide the "Generate deck" button) |
| Gateway + tool selection | Its own `agentcore.Gateway`, which catalog targets to attach, secret names, per-Lambda memory |
| Secret prefix | Namespace like `marketing-workflow/` — drives IAM scoping for that workload's tool Lambdas |
| Model choices | `defaultModelId`, optional planner model (`plannerModelId`), optional `modelCatalog` for per-task assignment |
| Workload identity | `workloadName` — resource naming, tagging, cost attribution |

## Workload config: the agent manifest

`workload.yaml` is the single developer-editable surface for agents, validated against the shared zod schema at `cdk synth` — a typo fails synth with an agent-and-field-precise error, never a deploy. Per agent:

```yaml
- name: audience_insight
  description: "Consumer research: segmentation, occasions, category trends. Web + social. Does NOT know our own portfolio (use product_expert)."
  instructions: |
    ... system prompt, with {{snippet:...}} for shared blocks ...
  tools:
    - gateway: default                  # resolves to the workload's gateway ARN
      allowedTools: [tavily_search, news_search, social_search]
    - browser: true                     # AgentCore managed browser
    # - codeInterpreter: true           # AgentCore code interpreter
  memory: true                          # OPT-IN cross-session memory (see below)
  limits: { maxIterations: 24, timeoutSeconds: 1800, maxTokens: 16384 }
  # thinkingEffort: high                # Anthropic adaptive thinking (planner uses this)
```

Three behaviors worth knowing, all learned from live incidents:

- **Descriptions are the planner's entire mental model of a worker** — it never sees the instructions. Write capabilities *and limits* into every description ("has NO web access — always give it dependsOn inputs"), or the planner will assign tasks the worker can't perform.
- **Cross-session memory is opt-in.** By default agents get session-scoped memory only (enough for within-session context; nothing carries between runs or workflows). `memory: true` enables semantic long-term memory — facts extracted from one session are recalled in later ones. Opt in deliberately: an early planner with default long-term memory leaked one workflow's topic into every other workflow's plans.
- **The derived worker catalog (names + descriptions + tool scopes) is seeded into DynamoDB on every deploy** and read at runtime — it outgrew Lambda's 4KB environment limit. `workload.yaml` remains the source of truth; edit → `cdk deploy` → catalog updates.

## Tool config: platform catalog, per-workload gateway

- **Platform ships the catalog** — target constructs (`GatewayMcpServerTarget` for federated hosted MCP servers, `GatewayToolTarget` for executor Lambdas) plus the executor implementations in `packages/tools/` and `tools-py/`. Any workload picks from this menu.
- **Each workload hosts its own gateway** and attaches only the targets it needs, wired to its own secret prefix. A workload can host more than one gateway to keep restricted tools away from most agents; see [Put tools on a second gateway](#put-tools-on-a-second-gateway). A workload can instead attach to another workload's gateway via `gatewayArn?` for shared quotas (how `examples/second-workload` reuses the marketing workflow's tools).

Tool access narrows at three levels: **gateway** (which targets the stack instantiates), **agent** (each harness's `allowedTools` and capability tools like browser/code interpreter), and **task** (the planner scopes each step's `allowedTools`; plan validation rejects anything outside the agent's list). Note the third level is validation + planner discipline today: the service-side per-tool runtime filter is disabled pending an AgentCore fix (decision D-24), and Cedar scoping is recorded intent pending PolicyEngine wiring. Dynamic agents run on one `dynamic_agent` harness that carries every tool (the default gateway, the browser and the code interpreter); the `tools` list the planner chooses for each one is prompt guidance only, not a grant or a filter (D-24, D-07, D-34).

**Key rotation**: after rotating `marketing-workflow/tavily-api-key`, redeploy — the gateway's credential provider reads the secret at deploy time, not per call. The Lambda-backed tools read their secrets at call time, so their rotations need no redeploy.

Adding a tool never touches platform construct code — see [Add a tool](#add-a-tool).

## How the planner works

The planner splits like the tool layer — the platform owns the machinery, the workload owns the domain prompt:

1. **Input assembly.** The planner harness receives the goal, today's date (a temporal anchor — it must phrase task recency relative to "today", never bake in dates), the **worker catalog** (names, descriptions, real tool names, read from the deploy-seeded table item), and the **model catalog** with complexity guidance so it can assign a cheaper or stronger model per task. When the workload deploys `dynamic_agent`, the user message also carries the dynamic-agent contract, the tools a dynamic agent can use, and the active rows of the dynamic agent catalog. The contract sits in the user message, not the system prompt, so an admin override of the planner's prompt cannot remove it (D-34). On a `replan-each-run` run it also carries the latest saved plan as the starting point (D-36).
2. **Drafting.** The planner returns a JSON plan document: 3–6 tasks, parallel-first `dependsOn`, self-contained prompts, minimum `allowedTools` per task, plus report instructions. The marketing-workflow example runs its planner on the deep-tier model (`deepModelId`) at **high adaptive-thinking effort** — plan decomposition is the highest-leverage reasoning step in the system.
3. **Validation with corrective retries.** Each attempt is parsed against the plan schema (ids, cycles, waves) and semantically validated: workers must exist, task tools must be a subset of the worker's, model ids must be in the catalog, no literal calendar dates, and every dynamic agent is used by a task, has a unique name, and lists only tools the `dynamic_agent` harness has. Failures are fed back into the *same* planner session ("fix ALL of the issues below") for up to 2 retries — the interpreter only ever runs a contract-valid plan referencing real workers with real tools. A run-time replan records its attempt count on the run (`plannerAttempts`).
4. **Runtime overrides.** Admins can change any agent's system prompt, model, and (for the planner) thinking effort from the web app's Settings page — applied per-invocation from the next run, no redeploy, deployed defaults always restorable.

## Dynamic agents

A dynamic agent is a specialist the planner defines inside a plan when no deployed worker fits a step. It is plan data: running one deploys nothing, and the runtime roles keep their no-control-plane boundary (D-10).

**Definition.** A plan's optional `dynamicAgents` array holds up to 25 definitions (the plan's task limit). Each has a snake_case `name`, a `description`, an optional `basedOn` (a system worker to specialise), an optional `model` (from the model catalog), an optional `tools` list, and a `prompt`. Validation requires every definition to be used by at least one task, and rejects a name that clashes with a system worker, a reserved name, or another workflow's catalog agent. Plans without `dynamicAgents` parse and save unchanged.

**Execution.** PrepareTaskInput resolves a task's `worker` in this order: a dynamic agent defined in the plan, then a system worker, then an active catalog agent. Dynamic and catalog agents run on the one `dynamic_agent` harness through the existing per-invocation override state (D-19), so the state machine has no extra states.
- **Prompt:** the `dynamic_agent` envelope (its admin override, or its `workload.yaml` instructions), then the base agent's instructions when `basedOn` is set, then a "Tools for this role" section, then the agent's prompt. A composed prompt over 50,000 characters fails the task. A per-invocation system prompt replaces the harness prompt rather than adding to it, which is why the envelope is re-sent each time (D-35).
- **Model:** the first of the admin override on `dynamic_agent`, the task's `modelOverride`, the agent's `model`, and the `dynamic_agent` default.
- **Sessions and concurrency:** each task gets its own session (`runId-taskId`). Independent tasks on dynamic agents fan out in parallel under the workflow's `maxConcurrency`. AgentCore's documented quotas apply per account, not per harness, and one harness handled 40 concurrent sessions in testing, so there is no harness pool (D-35).
- **Retries:** invoke retriers use full jitter with a 2-minute maximum delay; `throttleRetry` on `AgenticFoundation` adds a retrier for named throttling errors.

**Tools and the audit.** The `dynamic_agent` harness carries every tool: the default gateway, the browser and the code interpreter. The planner's `tools` list (validated against those tools) is advisory. It tells the agent which tools to use, and tasks on dynamic agents leave `allowedTools` empty (D-24, D-07). To make that checkable, PersistArtifact reads each task's own harness memory session with `bedrock-agentcore:ListEvents` (scoped to the harness memory ARNs) and stores `toolCalls: [{ name, calls, errors }]` on the task record. The read is best-effort and never fails the task. Counts cover every attempt, because retries reuse the session. The run page flags calls outside a dynamic or catalog agent's list; the harness-internal `retrieve_context` tool is exempt (D-37).

**The catalog.** An admin promotes a reviewed dynamic agent from a saved plan or a run with `PUT /settings/dynamic-agents/{name}`. The row lives at `AGENT_CATALOG/AGENT#<name>` with its provenance and a version, needs no deploy, and later plans reference it by name. The same route edits a row (with `baseVersion`) or restores a retired one; `DELETE /settings/dynamic-agents/{name}` retires it. Only admins can write; other users can read.

**Replan each run.** A `replan-each-run` run starts from the latest saved plan and keeps its dynamic agents verbatim unless they no longer validate or the goal no longer needs them. The run records `startingPlanVersion`, `plannerAttempts` and `dynamicAgentChanges`, and the run page lists the agents the replan created as "Generated this run (not reviewed)" (D-36).

**Accepted risks.** Any workflow owner, not only admins, can save a plan whose dynamic agents carry prompts that run with every tool. `replan-each-run` workflows may also create new, unreviewed dynamic agents on every run and run them on a schedule. Both are recorded as accepted risks in D-34; the tool-call audit is how you check what such an agent did.

To turn the feature off, leave `dynamic_agent` out of the workload's agents.

## Runtime configuration (Settings)

Everyone signed in can read; the Cognito `admin` group can edit. Per agent: system prompt override, model override (Bedrock-verified at save), thinking effort (planner), and read-only badges showing the agent's deployed tool surface. Org-wide: the model catalog offered to the planner. The `dynamic_agent` entry holds the envelope every dynamic agent's prompt starts with, and **Dynamic agent catalog** lists promoted agents, which admins can edit, retire, and restore. Changes apply from the next invocation; deploy-time defaults are re-seeded on every deploy and remain the fallback.

## Edit or add workers

Workers are entries in `examples/marketing-workflow/workload.yaml`. If the gap is a specialist prompt over tools the deployment already has, a [dynamic agent](#dynamic-agents) promoted to the catalog may be enough, with no deploy. Add a system worker when it needs its own tools, memory, limits, or a prompt that is reviewed and versioned in code. To change one: edit the YAML, `npm run build -w @agentic-platform/example-marketing-workflow`, `cdk deploy`. To add one, follow [`new-agent-in-a-day.md`](new-agent-in-a-day.md) — the worker map, IAM grants, planner catalog, config seeds, and API validation all derive from that one YAML entry. Checklist for a good worker:

- **Description states capabilities and limits** — it's all the planner sees. Say what the worker is for, what it can't do, and whether it needs `dependsOn` inputs.
- **Tools**: gateway tools by name, plus `browser: true` / `codeInterpreter: true` capabilities. Update the tool targets' `cedarScope` lists in the stack if you rename workers.
- **Memory**: leave off unless the agent genuinely benefits from remembering facts across runs.
- **Limits**: size `maxTokens` for the expected output (the platform carries it through per-task model overrides).
- Renaming or removing workers invalidates saved plans — the run action returns an actionable 422 and users re-draft (goals are preserved).

## Add a tool

Every tool an agent can call is a **target** on the workload's AgentCore Gateway. Three target types fit this platform, and none of them touches platform construct code:

| You have | Target type | Construct in this repo | Example |
|---|---|---|---|
| Your own tool code | Lambda function target | `GatewayToolTarget` | `news_search`, `social_search` (TypeScript), `currency_rates` (Python) |
| A provider's hosted MCP server, or your own MCP server | MCP server target | `GatewayMcpServerTarget` (API key or no auth) or the `Gateway.addMcpServerTarget` L2 | Tavily |
| An Amazon Bedrock managed knowledge base | Connector target (`bedrock-knowledge-bases`) | None yet: use the `CfnGatewayTarget` L1 | Not in the reference workload |

The gateway turns each target's tools into MCP tools named `<target-name>___<tool-name>`. The platform refers to tools by the bare `<tool-name>`.

### Steps for any new tool

1. **Add the target** to the workload stack (`examples/marketing-workflow/lib/marketing-workflow-stack.ts`), using one of the three subsections below. Add it to the default gateway, or to a [second gateway](#put-tools-on-a-second-gateway) if only some agents may reach it.
2. **Grant it to agents** in `workload.yaml`: add the tool name to the `allowedTools` of each worker that should use it, and to `dynamic_agent`'s list if dynamic agents may use it. The worker catalog, planner input, plan validation, Settings badges and plan editor all derive from these lists, so nothing else needs editing.
3. **Record the Cedar scope** on the target (`cedarScope`: the agent names allowed to call it, including `dynamic_agent`). Cedar is not enforced yet (D-07), so this is recorded intent.
4. **Update the stack test.** `marketing-workflow-stack.test.ts` asserts an exact `AWS::BedrockAgentCore::GatewayTarget` count. The stack-wide D-10 guard must keep passing: a target adds gateway and tool permissions, never control-plane ones.
5. **Build, test and deploy**: `npm run build`, `npm test`, then `cdk deploy` with your usual context.

**Every harness on a gateway can reach every tool on it.** Harness `allowedTools` must stay `['*']` (D-24), so the per-agent lists in `workload.yaml` steer the planner and validation but are not a runtime filter. Put a tool that only some agents should ever reach (for example, a knowledge base of restricted documents) on its own gateway, and attach that gateway only to those harnesses, as described in [Put tools on a second gateway](#put-tools-on-a-second-gateway).

### Put tools on a second gateway

Use a second gateway for tools that only some agents may reach, such as internal sources (knowledge bases, Jira, Confluence, Slack). Isolation works per gateway: an agent either has the gateway attached or it does not. The manifest loader already resolves named gateways, so no platform construct code changes. The steps below use `additional-gateway` as the gateway name; the reference workload's gateway is `marketing-tools`, bound as `default`.

1. **Create or import the gateway in the workload stack.** It must use the IAM authorizer, like the default gateway: harnesses call gateways with SigV4 (`bedrock-agentcore:InvokeGateway`), so a gateway with a JWT inbound authorizer (Cognito or another OAuth provider) rejects them.
   - **New gateway (preferred).** Define it in CDK so the gateway and its targets stay in code (D-10), then add targets to it exactly as for the default gateway:

     ```ts
     const additionalGateway = new agentcore.Gateway(this, 'AdditionalGateway', {
       gatewayName: 'additional-gateway',
       authorizerConfiguration: new agentcore.IamAuthorizer(),
     });
     ```

   - **Existing gateway created outside this stack.** Import it with `agentcore.Gateway.fromGatewayAttributes(this, 'AdditionalGateway', { gatewayArn, gatewayId, gatewayName, role })`, passing the values in through CDK context rather than hard-coding them. Its targets and its service role's permissions are then managed outside this repository.
2. **Bind it by name** in the stack's `loadWorkloadManifest` call. The key is the name `workload.yaml` uses. An unknown name fails synth and lists the names the stack provides.

   ```ts
   { gateways: { default: gateway.gatewayArn, 'additional-gateway': additionalGateway.gatewayArn } }
   ```

3. **Attach it to agents** in `workload.yaml` as an extra `gateway` entry, listing that gateway's tool names:

   ```yaml
   - name: product_expert
     tools:
       - gateway: default
         allowedTools: [tavily_search]
       - gateway: additional-gateway
         allowedTools: [policy_search]   # exact tool names on additional-gateway
   ```

   `HarnessAgent` renders each gateway entry as its own harness tool and grants `bedrock-agentcore:InvokeGateway` on that gateway's ARN only. Always list the tool names: the worker catalog the planner reads, plan validation and the Settings badges come from `allowedTools`. An entry without them shows a generic `gateway` badge, and the planner cannot assign those tools to tasks by name. The planner itself needs no gateway, because it plans from the worker catalog and never calls tools.
4. **Decide whether dynamic agents get it.** In the reference workload `dynamic_agent` attaches only the default gateway.
   - Leave `additional-gateway` off `dynamic_agent` to limit internal data to system agents, whose prompts are reviewed in code. Describe the internal-data capability in those agents' `description`, so the planner routes such steps to them.
   - Add it to `dynamic_agent` (with the tool names in its `allowedTools`) to give every planner-defined agent access. That includes agents a `replan-each-run` workflow creates on a schedule without review, an accepted risk recorded in D-34.

   Record the choice in `docs/decisions.md`.
5. **Update the stack test and Cedar scope.** `marketing-workflow-stack.test.ts` asserts exact counts of `AWS::BedrockAgentCore::Gateway` (1) and `AWS::BedrockAgentCore::GatewayTarget` resources, so a gateway defined in CDK and its targets change both. The stack-wide D-10 guard must keep passing. Set `cedarScope` on the new targets to the agents that attach the gateway.

**Keep tool names unique across gateways.** The worker catalog and plan validation use bare tool names, and the per-task tool-call audit strips everything up to the last `___`. If two gateways expose a tool with the same name (for example, two knowledge base targets that both expose `Retrieve`), the platform cannot tell them apart.

### Lambda function target (your own code)

Use this for tools you write. The gateway invokes the function directly for each tool call.

- **Write the handler** in `packages/tools/` (TypeScript, `createToolHandler`) or `tools-py/` (Python, stdlib plus boto3, no bundling). The Lambda `event` is the tool's input arguments. The `context` carries gateway metadata, including `bedrockAgentCoreToolName` in the form `<target>___<tool>`; strip the prefix if one function serves several tools. Return valid JSON, and return a meaningful error message rather than throwing, so the agent can recover. Set the function timeout above the tool's own fetch timeouts.
- **Write the tool schema**: `name`, `description`, and an object-type `inputSchema` (optional `outputSchema`). Inline it, as this repo does (`TOOL_DEFINITIONS` for TypeScript, a `.schema.json` beside each Python handler), or store it in S3. The description is all the model sees of the tool, so state what it does and when to use it.
- **Register it** with `GatewayToolTarget` (one Lambda per tool). The gateway's service role needs `lambda:InvokeFunction` on the function; the L2 target grants it. If the tool needs an API key, give the function's role `secretsmanager:GetSecretValue` on exactly that secret, as the stack does for `news_search`, and read the secret at call time so rotation needs no redeploy.
- **Private resources**: put the function in a VPC to reach private endpoints; the gateway still invokes it the same way.

Reference: [AWS Lambda function targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-add-target-lambda.html), [Set up permissions for AgentCore Gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-prerequisites-permissions.html).

### MCP server target (third-party or self-hosted MCP)

Use this when the provider already runs an MCP server, so no Lambda sits in between. Tavily is connected this way.

- **Requirements.** The server must offer tool capabilities (prompts and resources are optional), and speak a supported MCP protocol version: 2026-07-28, 2025-11-25, 2025-06-18 or 2025-03-26. Give the gateway the encoded HTTPS endpoint URL.
- **Authentication** (outbound, from the gateway to the server). The gateway holds the credential, so agents and harness roles never see it:
  - **API key**: an API key credential provider in AgentCore Identity, injected as a header or query parameter. `GatewayMcpServerTarget` supports this; pass the key as `SecretValue.secretsManager(...)`, never a literal. The secret must exist before deploy, because it resolves as a CloudFormation dynamic reference. The gateway reads it at deploy time, so rotating the key needs a redeploy.
  - **OAuth**: client credentials (two-legged), authorization code (three-legged), or on-behalf-of token exchange, configured as an OAuth2 credential provider in AgentCore Identity. Use the `Gateway.addMcpServerTarget` L2 with `GatewayCredentialProvider.fromOauthIdentity(...)`. Prefer client credentials here: workflow runs are unattended and often scheduled, so there is no signed-in user to complete a three-legged consent at run time.
  - **IAM (SigV4)**: the gateway signs requests with its service role. This works only when the server sits behind a service that verifies SigV4: AgentCore Runtime, another AgentCore Gateway, Amazon API Gateway, or a Lambda function URL. It is the natural choice for an MCP server you host yourself.
  - **No authorization**: supported, not recommended.
- **Tool discovery.** In the default listing mode the gateway calls `tools/list` (and the prompt and resource lists) when the target is created or updated, and caches the result. When the provider adds, removes or changes tools, call `SynchronizeGatewayTargets` (or redeploy), otherwise agents keep seeing the old list. `DYNAMIC` listing mode fetches capabilities per request instead, but does not work with semantic search or three-legged OAuth.
- **Extra tools are inert.** A provider's server may expose more tools than you need (Tavily also serves `tavily_crawl` and others). They sit on the gateway, but the planner offers an agent only the tools its `workload.yaml` entry lists. Remember that dynamic agents, whose harness reaches everything, are steered only by their prompt.
- **Third-party terms.** Calls go to the provider with your credentials and carry the agent's query text. Review the provider's terms and data handling, as the README notes for the bundled providers.

Reference: [MCP servers targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-MCPservers.html), [Set up outbound authorization for your gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html).

### Amazon Bedrock managed knowledge base (connector target)

Use this to let agents search documents you have ingested into an **Amazon Bedrock managed knowledge base** (Bedrock runs the vector store, ingestion and retrieval). AgentCore Gateway has a built-in connector for it, so there is no retrieval code to write.

> **Not yet built or verified in this repository.** The reference workload does not include a knowledge base, and the steps below follow the AWS documentation, not a tested deployment. Check them on a test stack first.

- **Prerequisites.** A managed knowledge base and its ID, in the same Region as the gateway. Managed knowledge bases are available in a subset of Regions, including ap-southeast-2; see [Supported AWS Regions](https://docs.aws.amazon.com/bedrock/latest/userguide/kb-managed-regions.html). The connector supports only managed knowledge bases. For a knowledge base on your own vector store (OpenSearch, S3 Vectors, Aurora and so on), write a Lambda function target that calls the Bedrock Agent Runtime `Retrieve` API instead.
- **Tools it exposes.** Two, each enabled by its own configuration entry:
  - `Retrieve`: one hybrid search returning the most relevant passages with source references. By default the agent can set only the query (`retrievalQuery.text`). Start with this one.
  - `AgenticRetrieveStream`: plans and runs several retrieval steps, then returns results and, by default, a synthesized answer with citations (set `generateResponse: false` to return results only and let the agent write the answer). It runs its own model loop, so it is slower and costs more than `Retrieve`.
- **Add the target.** There is no L2 helper for connector targets in `aws-cdk-lib` yet, so use the L1. Authentication must be the gateway's IAM role (`GATEWAY_IAM_ROLE`):

  ```ts
  new agentcore.CfnGatewayTarget(this, 'PolicyKb', {
    gatewayIdentifier: gateway.gatewayId,
    name: 'policy-kb', // tools become policy-kb___Retrieve, policy-kb___AgenticRetrieveStream
    credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
    targetConfiguration: {
      mcp: {
        connector: {
          source: { connectorId: 'bedrock-knowledge-bases' },
          configurations: [
            { name: 'Retrieve', parameterValues: { knowledgeBaseId: kbId } },
            {
              name: 'AgenticRetrieveStream',
              parameterValues: {
                retrievers: [{ configuration: { knowledgeBase: { knowledgeBaseId: kbId } } }],
                agenticRetrieveConfiguration: { maxAgentIteration: 5 },
                generateResponse: false,
              },
            },
          ],
        },
      },
    },
  });
  ```

  Omit the `AgenticRetrieveStream` entry if you only want `Retrieve`. After creation the gateway validates the binding (including a `GetKnowledgeBase` call) and the target becomes `READY`; a `FAILED` status carries the reason.
- **Permissions on the gateway's service role.** `bedrock:GetKnowledgeBase` and `bedrock:Retrieve` on the knowledge base ARN, plus `bedrock:AgenticRetrieveStream` on `*` if you enable that tool (the action has no resource-level scoping). Include `GetKnowledgeBase` either way. Callers need no extra permission: harnesses already invoke the gateway.

  ```ts
  const kbArn = this.formatArn({ service: 'bedrock', resource: 'knowledge-base', resourceName: kbId });
  gateway.role.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['bedrock:GetKnowledgeBase', 'bedrock:Retrieve'],
    resources: [kbArn],
  }));
  // Only if the AgenticRetrieveStream configuration is enabled:
  gateway.role.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['bedrock:AgenticRetrieveStream'],
    resources: ['*'],
  }));
  ```

  The `*` grant will also need a cdk-nag `AwsSolutions-IAM5` suppression with this reason, in the same path-scoped style as the existing ones (D-38).
- **What the agent can set.** The administrator fixes the knowledge base ID and retrieval settings in `parameterValues`. To let the agent set more, such as `numberOfResults` or a metadata `filter`, expose those fields with `parameterOverrides`. Anything you expose, the model can set to any value.
- **Per-user access control is not available here.** The gateway does not fill the knowledge base's `userContext` from the caller's identity, and workflow tasks run as the harness, not as a person. Treat everything in the knowledge base as readable by every agent on that gateway, and use a separate gateway (see [Put tools on a second gateway](#put-tools-on-a-second-gateway)) for restricted content.
- **Grant it in `workload.yaml`** as `Retrieve` (and `AgenticRetrieveStream`). Two open points to check on your test stack: that the platform's tool-name handling resolves these names correctly, and what happens if two knowledge base targets on one gateway both expose a `Retrieve` tool. Until that is checked, use one knowledge base target per gateway.

Reference: [Amazon Bedrock Managed Knowledge Bases as Connector Target](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-connector-managed-kb.html), [Define the gateway target configuration](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-add-target-api-target-config.html), [Connect to your knowledge base through AgentCore Gateway](https://docs.aws.amazon.com/bedrock/latest/userguide/kb-gateway-target.html).

## Building your own workload

The whole point of the platform: a new workload is configuration, not construct code. `examples/second-workload` is a complete competitor-monitoring workload in a single file:

```ts
import { AgenticFoundation } from '@agentic-platform/constructs';

new AgenticFoundation(this, 'CompetitorSnapshot', {
  workloadName: 'competitor-snapshot',
  defaultModelId: props.defaultModelId,
  agents, // planner, competitor_research, report_generator configs
  maxConcurrency: 3,
});
```

That one construct provisions the KMS key, DynamoDB table, artifact bucket, harness agents, plan-interpreter state machine, scheduler, observability pack, and runtime-config seeds — all cost-tagged. An agent named `planner` is automatically wired as the planning harness and one named `report_chat` as the report assistant (exposed as `foundation.reportChat`, invoked only by the API); everything else becomes a worker the planner can assign tasks to. Omit `report_chat` and the chat route answers 503 — the report worker is deliberately not reused for chat. A third reserved name, `dynamic_agent`, is wired as the shared harness for planner-defined dynamic agents (exposed as `foundation.dynamicAgent`; it must not enable memory). Omit it and dynamic agents are disabled: the planner is not offered them and plans that define them fail validation.

`second-workload` deliberately uses inline TypeScript agent configs to show the typed alternative to `workload.yaml` — both surfaces validate against the same zod schema.

### Report chat and edits

`POST /runs/{runId}/chat` grounds the `report_chat` harness on the run's current report plus every succeeded task's output (character-budgeted), applies the same admin prompt/model overrides as workers, and returns the answer. The conversation lives in the web app's tools drawer beside the report; the transcript length is an org setting (Settings → Report chat, default 100 turns).

When the user asks for a change, the agent plans every edit the request implies and proposes them all at once, one entry per affected section (an existing heading plus the raw-markdown replacement), which the API validates against the current report and drops per entry when it cannot apply. The web app then renders the whole report in review mode: each proposed section appears in place as a word-level diff with its own Accept / Keep current toggle, a sticky bar offers Accept all / Keep all current and Save, and nothing is written until Save. What a replacement stands in for is decided by its shape (`editTarget` in `plan-schema`): a bare heading line renames the section and keeps everything under it; a replacement without sub-headings edits the section's own text and keeps its sub-sections; one with sub-headings restructures that whole range. An edit that would keep under 30% of a section's words starts as Keep current with a warning, so large cuts are opted into per section (D-31).

Saves go through `PUT /runs/{runId}/report`: the generated `report.md` is never overwritten — each save writes `report.v<n>.md`, appends to the run's `reportVersions`, moves `reportArtifactKey` to the newest, and rejects stale `baseVersion`s with a 409. Only the workflow owner or an admin can save.

Chat answers stream. The web app posts to `/chat/runs/{runId}/chat` on its own CloudFront distribution; that behavior fronts an **AWS_IAM Lambda Function URL** with Origin Access Control, running the same grounding code with response streaming and server-sent events — because API Gateway HTTP API buffers responses and caps integrations at 29s, too short for a section rewrite (D-30). The URL is never public (a NONE-auth URL is stripped by account guardrails within minutes — live finding); CloudFront signs origin requests, and the handler still verifies the Cognito id token itself before any AWS call. The function is read-only and can invoke only the `report_chat` harness. `AgenticApi` exposes `chatStreamFunctionUrl` for stacks to mount the same way; the buffered `POST /runs/{runId}/chat` route remains the SPA's fallback when no `chatStreamUrl` is configured.


### Slide decks

The report page's **Generate deck** button calls `POST /runs/{runId}/decks` with the report version on screen (D-39). The router writes a `DECK#v<n>` record in the run's partition and async-invokes the foundation's `GenerateDeck` Lambda, then returns 202; the page polls `GET /runs/{runId}/decks` every 4 s. The job reads that report version, invokes the `deck_generator` harness, and parses its answer: a plain-text outline in which every slide starts with `=== slide: <layout>` (title, section, bullets, table, metrics, comparison, decision, ask or sources) followed by `key: value` fields, `- ` bullets and `|` table rows. The parser and its limits, sized for a business audience (6–12 slides, at most 4 bullets of 100 characters, a 5×4 table, 90-character titles, detail in the speaker notes), live in `plan-schema/src/deck.ts`; validation issues name the slide and go back to the agent as one repair turn in the same session. The outline format is sent in the user message rather than the harness prompt, so an admin prompt override cannot break parsing. The storyline is the `deck_generator` prompt in `workload.yaml`, which the example sets to title, executive summary, key insights, a data-driven decision, the ask, gaps and a sources appendix.

Code does all the layout: `lib/deck-render.ts` renders the validated deck with pptxgenjs on a 16:9 canvas, one function per layout, a footer with sources and page number, and speaker notes from `notes`. Fonts, colours and an optional logo come from the workload's theme file (`-c deckThemeFile=`), which each deploy seeds into `CONFIG/DECK_THEME`; an invalid or missing theme renders the default look. To change the storyline, the content limits or the theme, see [Slide decks: tune the content and apply a theme](slide-decks.md). The job writes `deck.v<n>.pptx` and `deck.v<n>.json` next to the report and records the slide count plus warnings for any figure on a slide that does not appear in the report. The download reuses the presigned artifact URL route.

There is one deck per report version: a conditional put only replaces a missing, failed or abandoned record, so repeated clicks share one job and a finished deck is returned as-is. Every job write is conditional on its `jobId` and the function has no async retries. The job may read report artifacts, write deck artifacts and invoke only the deck harness; the router may only start the job.

## Tests and smoke test

```bash
npm test                          # schema, constructs, handlers, synth assertions, IAM guards
cd tools-py && python3 -m pytest  # 9 tests for the Python gateway tools
```

Against a deployed app, `node scripts/browser-smoke.mjs` walks every user-facing function headlessly (set `APP_URL`, `APP_USER`, `APP_PASSWORD`). `node scripts/browser-dynamic-agents.mjs` checks the dynamic-agent screens as an admin and as a member: plan editor, run page, promotion, the catalog, replan provenance and tool calls. Its header lists the phases and environment variables.

## Repository layout

```
agentic-platform/
├── packages/
│   ├── constructs/       # AgenticFoundation, HarnessAgent, AgenticWorkflow,
│   │                     # GatewayToolTarget, GatewayMcpServerTarget,
│   │                     # WorkflowScheduler, ObservabilityPack
│   ├── plan-schema/      # zod schemas: harness config, plan document, run/task
│   │                     # records, wave computation — shared by backend and frontend
│   ├── api/              # AgenticApi: HTTP API + Cognito + router/planner-job Lambdas
│   ├── tools/            # Gateway tool executors, bundled one Lambda per tool
│   └── webapp/           # React SPA: workflows, plan editor, runs, artifacts, Settings
├── tools-py/             # Python gateway tools (stdlib + boto3, no bundling)
├── examples/
│   ├── marketing-workflow/ # Reference workload: ten agents + the dynamic_agent harness in workload.yaml
│   └── second-workload/  # Reuse proof: a complete second workload in one config file
├── docs/                 # Architecture diagram, runbooks, decision log
├── evals/                # Report quality rubric (LLM-as-judge criteria)
└── scripts/              # Playwright utilities: UI smoke test, dynamic-agent check, docs screenshots
```

## Cost tagging and observability

### Per-run and per-task cost (in-app)

Token usage is captured from every worker invocation and stored idempotently: per task (`tokens` on the task record) and per run (input/output totals on the run record, shown on the run detail page). Input totals include prompt-cache reads and writes. The harness's `Usage.InputTokens` leaves those out, so the platform uses the cache fields when present and otherwise `TotalTokens` minus `OutputTokens`; the result matched Bedrock's billing metrics exactly in testing. Run records from before this fix under-report input. This is the complete ledger — use it for step- and workflow-level analysis.

### Bedrock cost attribution (billing)

Bedrock inference spend is attributed per agent via **IAM-principal cost allocation tags**: every harness has its own execution role, tagged `agent=<name>`, `workload=<name>`, `managed-by=agentic-platform` at creation. Bedrock propagates the calling principal's tags into Cost Explorer and CUR (`iamPrincipal/<key>` columns), splitting model spend per agent and per workload — no application inference profiles needed.

One-time activation per (payer) account, after the first tagged Bedrock call has been made (the key won't exist in Billing before that, and can take up to 24h to appear):

```bash
aws ce update-cost-allocation-tags-status --region us-east-1 \
  --cost-allocation-tags-status TagKey=agent,Status=Active \
    TagKey=workload,Status=Active TagKey=managed-by,Status=Active
```

Caveats: activation requires the Organizations **management account** (or a standalone account); attribution is **not retroactive** — only usage after activation is tagged; CUR/Cost Explorer data lags about a day.

> ⚠️ **Harness tags are immutable post-create.** The `AWS::BedrockAgentCore::Harness` CloudFormation handler currently fails any tag-modifying update, and CloudFormation *stack tags* propagate to all resources — so never add stack-level tags to a workload stack. Tags are applied as create-time properties by the constructs instead.

### Observability

- CloudWatch dashboard per workload (runs, failures, latency), failure alarms, DLQ + alarm on scheduled runs.
- **Traces**: the Step Functions state machine and every harness-calling Lambda run with active tracing, so harness invocations carry a sampled trace context into **CloudWatch GenAI Observability** (requires Transaction Search enabled in the account). The AgentCore runtimes emit full agent traces — model calls, tool calls, token usage per span.
- **Sampling**: capture follows your X-Ray sampling rules. With the default rule (5%, 1/sec reservoir) most low-volume invocations are traced but parallel task waves are sampled; add a scoped 100% rule for the workload's services if you want every invocation traced (trace pricing is negligible next to model tokens). Treat traces as the drill-down and the DynamoDB token ledger as the complete record.
- Per-model token totals are also emitted as CloudWatch metrics (`bedrock-agentcore` namespace, `gen_ai.client.token.usage`).

## Security posture

- Least-privilege IAM per harness and per tool Lambda, derived from each agent's declared tools
- Runtime roles carry **no control-plane permissions**: the app cannot create harnesses, state machines, or roles. The only resource ever created at runtime is a per-workflow EventBridge schedule (through one fixed, single-purpose role)
- One KMS customer-managed key per workload encrypting artifacts, tables, and logs; S3 public access blocked, SSL enforced
- Tool credentials live in Secrets Manager, resolved inside tool Lambdas — never in agent configs or agent-readable environment variables
- Every API route requires a Cognito JWT; artifact reads use short-lived presigned URLs scoped to the run prefix
- Cross-session agent memory is opt-in; the planner's memory is session-scoped by design
- Per-agent tool scoping via `allowedTools` at the worker-catalog and plan-validation level (the service-side harness filter is disabled pending an AgentCore fix — see decision D-24)
- Dynamic agents share one harness that reaches every tool; their `tools` lists are guidance, so each task records the tools it called (`toolCalls`, D-37) for review before an agent is promoted

For the full production-readiness assessment — six pillars, GenAI considerations, a code-level security review, and the before-production shortlist — see the [Well-Architected review](well-architected-review.md).
