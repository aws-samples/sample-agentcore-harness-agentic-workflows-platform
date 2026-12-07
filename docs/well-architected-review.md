# Well-Architected Review — production considerations

A six-pillar review of the platform as deployed by the marketing-workflow reference stack,
plus generative-AI-specific considerations. Each finding lists current state
(verified in code or live), the production gap, and a recommendation.
Severity: **H** (address before production), **M** (address early in
production), **L** (accepted trade-off to revisit).

Reviewed: September 2026, against the state of `main` after the marketing
roster, memory, cost-attribution, and observability changes. Updated
December 2026 for the security-scan remediation (D-38): scoped model
invocation, cdk-nag checks on every synth, dependency upgrades, and new
execution and access logs.

## Summary — before production shortlist

| # | Finding | Pillar | Severity |
|---|---|---|---|
| 1 | No WAF on CloudFront or the HTTP API; no API throttling limits configured | Security | H |
| 2 | Prompt-injection surface: fetched web content flows into agent context untreated; no Bedrock Guardrails on output ([SEC-H2](#sec-h2--prompt-injection-has-no-output-side-control)) | Security (GenAI) | H |
| 3 | Per-task `allowedTools` not runtime-enforced (AgentCore D-24); Cedar scoping is recorded intent only. Dynamic agents widen this: one harness with every tool runs planner-written prompts, unreviewed on replan-each-run workflows (D-34, accepted risk R-1), and their `tools` list is advisory; any workflow owner can author those all-tools system prompts in a static plan (admin-only before, D-19) | Security | H (external dependency) |
| 4 | No CI/CD pipeline in-repo; deploys are workstation-run `cdk deploy` | Operational Excellence | H |
| 5 | No per-run cost ceiling — a runaway plan is bounded only by maxIterations × maxTokens × task count | Cost | M |
| 6 | Cognito: no MFA, no advanced security mode; admin group is the only RBAC | Security | M |
| 7 | Single-region; DR = PITR + versioned bucket, no cross-region strategy | Reliability | M |
| 8 | Tool API keys in Secrets Manager without rotation | Security | M |

Items resolved since the initial review (tenancy enforcement, alarm
notification wiring, Lambda log retention, artifact lifecycle, bucket CORS,
SPA security headers, model-invocation scoping, dependency vulnerabilities,
IaC rule checks, execution and API access logs, a TLS-only alarm topic) are
recorded in the
[remediation log](#remediation-log) at the end of this document.

---

## 1. Operational Excellence

**In place (verified):**
- One-construct provisioning (`AgenticFoundation`) — infrastructure is reviewable configuration; synth/unit tests including IAM guards; a headless UI smoke test (`scripts/browser-smoke.mjs`).
- cdk-nag `AwsSolutionsChecks` on every synth of the reference stack, with 0 non-compliant findings. Every suppression is scoped to a resource path and carries a written reason (`examples/marketing-workflow/lib/nag-suppressions.ts`), and `test/nag.test.ts` fails `npm test` on any new unsuppressed finding.
- The interpreter state machine logs every execution (`/aws/vendedlogs/states/…`, log level ALL with execution data excluded, so task outputs and report text never reach the logs), and the HTTP API writes access logs with request metadata only. Both keep 3 months.
- CloudWatch dashboard per workload; execution-failure alarm; scheduler DLQ + alarm.
- Decision log (`docs/decisions.md`) capturing live-verified service behaviors — unusual and valuable.
- Runtime configuration (prompts, models, thinking effort) changeable without redeploy, with deployed defaults always restorable.

**Findings:**

- **M — Alarm coverage is minimal.** Run-failure and scheduler-DLQ alarms now notify the per-workload SNS topic (see remediation log), but that is the entire alarm set. Add alarms for API 5xx rate, planner-job failures, harness runtime errors (log metric filters or `aws/spans`), and Bedrock throttling.
- **H — No delivery pipeline.** All deploys this cycle were workstation-run. For production: a pipeline (CodePipeline/GitHub Actions) running build → tests → synth diff → staged deploy, with the direct-update caveat documented (change-set deploys false-negative on IAM tag-only changes — live finding).
- **M — Runbooks are partial.** `new-agent-in-a-day.md` covers authoring; there is no incident runbook (stuck run, zombie execution reconciliation exists in code but isn't documented for operators, harness "Internal Failure" on update, memory janitor timeout).
- **L — Lambda runtime upgrades.** Functions are pinned to Node.js 22.x and Python 3.13 (cdk-nag L1 is suppressed for that reason). Track runtime deprecation dates and ship each upgrade as its own live-verified change.
- **L — Report quality is a rubric, not a gate.** `evals/report-quality-rubric.md` is manual. Consider a scheduled LLM-as-judge eval over recent artifacts with a dashboard metric.

## 2. Security

**In place (verified):**
- Least-privilege IAM per harness (tool-family-derived) and per tool Lambda (exactly one secret each); runtime roles carry no control-plane permissions (tested: no `CreateHarness`/`CreateRole`/`CreateStateMachine`).
- Per-workload KMS CMK with rotation; DDB + S3 + logs encrypted; S3 block-public-access + SSL enforced; presigned URLs scoped to the run prefix.
- Cognito JWT on every route; self-signup disabled; 12-char password policy; admin mutations gated server-side.
- Secrets never reach agent configs or agent-readable env.
- Harness model invocation is scoped (D-38): the execution role allows this account's inference profiles and foundation models in the stack's region, and foundation models in other regions only when called through one of those profiles (`bedrock:InferenceProfileArn` condition). Live-verified for the Opus, Sonnet and Haiku 5.5 cross-region profiles, including per-invocation model overrides.
- The alarm topic is TLS-only, with an explicit Allow for CloudWatch to publish, conditioned on the account and alarm ARNs.

**Findings:**

- **H — No WAF, no throttling.** CloudFront (webapp) and the HTTP API have no WAF web ACL and no configured throttle (HTTP API account-default limits only). The API fronts expensive operations (plan drafting = deep-model invocation): add AWS WAF (managed rules + rate-based rule) and route-level throttling, especially `POST /workflows/*/plan-drafts` and `/run`. (cdk-nag CFR2 is suppressed against this item.)
- **H — Per-task tool scoping is not runtime-enforced.** The service-side `allowedTools` filter is disabled (any concrete list exposes zero tools — D-24) and Cedar policies are metadata. A prompt-injected worker can call any tool its harness carries. Mitigations until AWS fixes: keep harness-level tool grants minimal (done), monitor tool-call spans, revisit D-24 each AgentCore release. Dynamic agents (D-34) widen the exposure: the shared `dynamic_agent` harness carries every tool (gateway, browser, code interpreter) and runs planner-written prompts, which replan-each-run workflows create and run without review (accepted risk R-1). Their planner-chosen `tools` list is prompt guidance only, not enforcement. Each task record now lists the tools its session called, and the run page flags calls outside a dynamic or catalog agent's list (D-37), which shows drift after the fact but does not prevent it. Any workflow owner, not only an admin, can also write these system prompts by saving a static plan; prompt overrides were admin-only before (D-19).
- **M — Cognito hardening.** No MFA, no threat protection / advanced security mode, default token validity. Enable MFA (at least for `admin`), plus adaptive auth if moving beyond a demo user base.
- **M — Secret rotation.** Tool API keys are create-once. Tavily's key is read at deploy time by the gateway credential provider (rotation requires redeploy — document or automate); NewsAPI/EnsembleData keys are call-time reads and rotate cleanly.
- **L — S3 CORS `allowedOrigins: ['*']`** on the artifacts bucket (GET-only, presigned-auth). Tighten to the CloudFront origin for defense in depth.
- **L — CloudTrail/data events** — no explicit trail configuration in-repo; production accounts should ensure management + relevant data events (S3 artifacts bucket, DDB) per org policy.
- **L — Default CloudFront certificate.** The SPA is served on `*.cloudfront.net`, whose minimum TLS version CloudFront fixes. With a custom domain and certificate, set the minimum protocol to `TLSv1.2_2021` (cdk-nag CFR4).
- **L — Wildcards with no resource-level permissions (accepted, D-38).** X-Ray segments, telemetry and sampling; `cloudwatch:PutMetricData` (conditioned to the `bedrock-agentcore` namespace); `bedrock:ListFoundationModels` and `ListInferenceProfiles`; AgentCore `ListMemories`; and browser and code-interpreter sessions, whose ids the service generates. None of these actions can be scoped to a resource ARN.

Code-level security findings — tenancy enforcement, LLM-output rendering,
CORS/CSP, auth flow, dependencies, egress — are detailed in the
[Security review: detailed findings](#security-review-detailed-findings)
section below.

## 3. Reliability

**In place (verified):**
- Serverless/multi-AZ by construction; DDB PITR enabled; artifacts bucket versioned; on-demand capacity (no table throughput to size).
- Failure containment as a first-class design: per-task failure policies, skip propagation with reasons, reports that declare gaps, zombie-run reconciliation for uncatchable States.Runtime failures, idempotent token accounting (no double-count on SFN retries).
- Retries on harness invocation (throttle-friendly backoff); planner corrective retries in-session; memory janitor serializes async memory deletion against stack lifecycle.
- Stale-plan guard re-validates saved plans against current catalogs at run start (422 instead of deep failure).

**Findings:**

- **M — Single region, no DR posture.** PITR (35 days) + versioning is point-in-time restore, not DR. Define RTO/RPO; if they matter: cross-region S3 replication for artifacts, DDB backups (AWS Backup) or global tables, and a documented redeploy path (region is a context flag; AgentCore availability gates the choice).
- **M — Bedrock quota pressure is handled, not managed.** `maxConcurrency: 3` and SFN retries absorb throttling, but there is no visibility (no alarm on throttle-classified failures) and no per-model quota headroom tracking. Add a metric filter/alarm on ThrottlingException in harness logs.
- **L — Harness updates are fragile.** Live findings: tag-modifying harness updates fail with "Internal Failure"; the CFN handler is young. Treat harness-touching deploys as higher-risk changes (deploy in a quiet window; the roster-replacement path — delete + create — proved more reliable than in-place mutation).
- **L — No load/chaos validation.** Concurrency, quota, and failure-policy behavior are unit-tested but not exercised at production volumes.

## 4. Performance Efficiency

**In place (verified):**
- Parallel wave execution (Map state fan-out) directly against harnesses — no Lambda shim in the hot path; per-task model assignment (cheap models for cheap tasks, deep model where it pays); planner thinking budget spent where leverage is highest.
- Worker catalog moved to DynamoDB (removed the 4KB env constraint on descriptions — richer planner routing without transport limits).
- Session-scoped memory avoids unbounded context growth; dependency-input budgets (`MAX_DEP_CHARS`/`MAX_TOTAL_CHARS`) cap prompt size.

**Findings:**

- **M — Planner latency is user-facing.** Plan drafting runs 1–2 minutes end to end, split between runtime session startup and generating a ~4–5k-token plan document (the deep model at high thinking effort). Model-side options: expose effort as a per-draft choice, or default to `medium` and let admins raise it. For the startup half, see the session-provisioning row under [known service-dependency risks](#known-service-dependency-risks-live-verified). Drafting streams progress (D-32) so the wait is legible rather than hidden, and its first phase is labelled as startup rather than reasoning.
- **M — First-invocation latency dominates short interactions.** A runtime session is provisioned before its first invocation runs, so the first turn of a conversation — or a one-shot plan draft — can take tens of seconds, while later turns on the same session answer in a few. Treat any specific figure as indicative: measure in your own account, region and traffic pattern before designing around a number. Note also that the runtime's in-container latency metrics do not observe provisioning, so a dashboard built only on them understates what users experience; time requests at the caller as well. **In place:** session affinity for report chat — one session per conversation thread, grounding sent once (D-33) — which keeps every turn after the first on a live session; idle sessions stayed usable across gaps from 2 to 20 minutes. **Options considered and not taken:**
  - *Pre-warm on intent.* Let the client choose the session id and send a tiny throwaway invocation when the user shows intent (goal-field focus, chat drawer open), so provisioning overlaps the time they spend composing. Effective when measured, but it spends on interactions that never happen, adds log noise, and leaves a throwaway turn in the session history — for the planner, whose contract is "return ONLY the JSON plan document", that needs a plan-quality spike before it could ship.
  - *Standing keep-warm.* Does not work mechanically, quite apart from cost: sessions are provisioned independently, so a warming job keeps only its own sessions alive and cannot warm one a user is about to create. Idle sessions also continue to bill memory — see [AgentCore pricing](https://aws.amazon.com/bedrock/agentcore/pricing/).
  - *Harness `lifecycleConfiguration`* (`environment.agentCoreRuntimeEnvironment`, exposing `idleRuntimeSessionTimeout` and `maxLifetime`) widens the window in which session affinity pays, trading idle memory cost against fewer cold starts. Left at defaults.
  - *Bypassing the harness for tool-less agents.* Five of the ten example agents declare no tools and run a single event-loop cycle, so calling Bedrock `Converse` directly would take the runtime out of the path. Rejected as an architecture: it forecloses adding tools, skills or a knowledge base by configuration, which is the reason these are harnesses, and it would mean re-implementing tool dispatch and per-invocation tool scoping by hand.
  - *`platformVersion: V2`* (snapshot-based start, aimed at keeping cold starts fast and consistent regardless of image size) is available on `CfnRuntime` but not on `CfnHarness` as at this review.
- **L — `maxConcurrency: 3` is a demo posture.** Production should size wave fan-out against actual Bedrock TPS/TPM quotas per model, ideally per-model concurrency rather than one global cap.
- **L — Polling everywhere** (run status ≤5s, draft polling). Fine at low volume; WebSocket/AppSync push is the known v2 item.
- **L — Dynamic agent catalog payload (D-34, tracked risk CP-1).** GET /settings returns every catalog row with its prompt (up to 20,000 characters each), unpaginated, to every signed-in user, and the Settings, Workflow detail and plan editor views all load it; the planner also lists every active row. Rows come only from admin promotion. Trim prompts from the list response or paginate before the catalog reaches a few hundred rows, and watch planner input tokens.

## 5. Cost Optimization

**In place (verified):**
- Serverless idle floor (~$5/month); on-demand DDB; per-task/per-run token ledger (idempotent) surfaced in the UI; per-model token CloudWatch metrics.
- Per-agent Bedrock cost attribution via IAM-principal tags on execution roles (`agent`, `workload`, `managed-by`) — billing-grade split once activated; per-task model assignment steers spend down.

**Findings:**

- **M — No cost ceiling per run/workflow.** Bounded only by plan size (≤25 tasks, planner told 3–6) × `maxIterations` × `maxTokens`. A misbehaving scheduled workflow burns until noticed. Add: AWS Budgets alert on the workload tag, an alarm on token-usage rate, and (roadmap) a per-run token budget enforced by the interpreter.
- **L — Log retention gaps remain** for the workload tool Lambdas and the service-created harness runtime log groups (`/aws/bedrock-agentcore/runtimes/*`) — interpreter and API Lambdas, the interpreter's execution log group and the HTTP API access logs are bounded at 3 months (see remediation log). Harness runtime groups need `logs.LogGroup` pre-creation or a retention-setter.
- **M — Cost-attribution gaps to close (roadmap already agreed):** persist effective `modelId` per task, capture planner token usage from stream metadata, price table × ledger for dollars-per-step, cross-workflow usage rollup. Raw token data is captured; dollars are not yet computed.
- **L — Cost allocation activation is manual** per payer account and non-retroactive — documented in the README; keep it in the new-environment runbook.

## 6. Sustainability

- Serverless + on-demand everywhere; no idle compute. The dominant footprint is model inference: the per-task model assignment (small models for small tasks) and prompt budgets are the effective levers, both in place. Right-size `thinkingEffort` and model tiers per task rather than defaulting everything to the deep model. **L** overall.

## GenAI-specific considerations (beyond the six pillars)

- **H — Prompt injection.** Workers fetch arbitrary web pages (browser tool) and social content into their context. A hostile page can attempt tool misuse or exfiltration via report content. Current mitigations: minimal harness tool grants, no secrets in agent reach, output is a report reviewed by humans. Missing: Bedrock Guardrails (or equivalent) on worker/report output, an injection-aware fetch policy, and red-team evals.
- **M — Model invocation logging.** Bedrock invocation logging is not enabled; for audit/compliance in production, enable it (CloudWatch/S3) with the workload CMK — noting prompt content is sensitive.
- **M — Memory governance.** Cross-session memory is opt-in (post-incident posture) and events expire at 30 days, but there is no PII policy for what workers may store in semantic memory. Document what `brand_intelligence` may retain; keep the opt-in bar high.
- **L — Human-in-the-loop is a strength.** Plans are reviewed/edited before saving (static mode); keep `replan-each-run` for low-stakes workflows only, since it removes the review gate: each run may create dynamic agents nobody has reviewed (D-34). Promoting a dynamic agent is the review point for reuse, and the promote dialog shows the tools its run called (D-37).
- **L — Eval automation.** The report rubric should become a scheduled judge run before production claims about output quality.

## Security review: detailed findings

A code-level review of the actual enforcement paths — authentication and
authorization in the API handlers, tenant isolation, rendering of LLM
output, token handling in the SPA, secret hygiene, IAM grants, and the
dependency tree. Complements the Security pillar above, which covers
architecture posture.

### Controls verified effective

| Control | Where | Verified |
|---|---|---|
| JWT required on every route | HTTP API default Cognito authorizer | Config + no unauthenticated routes |
| LLM output XSS defense | `webapp/components/Markdown.tsx` | All agent-generated markdown rendered through `marked` → **DOMPurify.sanitize** before `dangerouslySetInnerHTML` |
| Owner-or-admin on spend/mutation routes | `api-router.ts` shared `requireOwnerOrAdmin` guard on update, delete, savePlan, runNow, createPlanDraft, putSchedule | `createdBy` vs caller, admin override; creatorless records admin-only |
| Admin gating on privileged config | `putAgentConfig`, `putOrgSettings` | Server-side `cognito:groups` check; changes record `updatedBy`/`updatedAt` |
| Artifact access scoping | `getArtifactUrl` | Presigned GET, 300 s TTL, key must prefix-match the run (`artifactKeyBelongsToRun` rejects `..` traversal) — bytes never proxy through Lambda |
| Injection-safe data layer | all handlers | DynamoDB expression attribute values throughout; no string-built expressions |
| Planner output is untrusted input | `planner-client` / `savePlan` | Schema + semantic validation (workers, tools, models, no date literals) before any plan executes; corrective retries never bypass validation |
| Secret isolation | tool Lambdas, gateway | One secret per tool role (`marketing-workflow/<key>-*` exact-match ARNs); secrets never in agent configs or agent-readable env |
| No runtime control plane | all runtime roles | IAM guard tests assert no `CreateHarness`/`CreateRole`/`CreateStateMachine` |
| Token storage | `webapp/auth.ts` | `sessionStorage` (not `localStorage`); expiry enforced client-side; no refresh-token persistence |
| Streaming chat endpoint is never public | `AgenticApi` chat-stream Function URL + `chat-stream.ts` | URL auth is `AWS_IAM`; only the SPA's CloudFront distribution may invoke it (OAC SigV4, resource policy scoped to that distribution ARN — a NONE-auth first cut was stripped by account guardrails within minutes, D-30); the handler independently verifies the Cognito id token (`aws-jwt-verify`, pool + client id) before any AWS call; function role is read-only plus invoke on the single `report_chat` harness — saves go through the authorizer-guarded router |
| Report edits are reviewed, versioned, and scoped | `report-chat.ts`, `report-sections.ts`, `PUT /runs/{id}/report` | Every proposal is validated against the current report and applied only on an explicit owner/admin save; each save is a new `report.v<n>.md` (the generated original is immutable) with `savedBy`, and a stale `baseVersion` is rejected with 409; no unfenced-prose inference of edits (removed after it absorbed chat text into a saved report, D-31) |
| Repo hygiene | git | No hardcoded credentials in tracked files (pattern scan); `cdk.out` untracked. Scanner findings accepted rather than fixed are listed under [Accepted scanner findings](#accepted-scanner-findings) |
| Scoped model invocation | harness execution roles | Three statements replace `*`; cross-region legs only through the account's inference profiles; exact ARNs and the condition pinned in tests; live-verified (D-38) |
| IaC rule checks | `examples/marketing-workflow` synth | cdk-nag `AwsSolutionsChecks`, 0 non-compliant; path-scoped suppressions with reasons; `nag.test.ts` gate |

### SEC-L4 · Tenancy is owner-or-admin on mutations, open on reads

Spend and mutation routes (`savePlan`, `runNow`, `createPlanDraft`,
`putSchedule`, plus the original update/delete) enforce owner-or-admin
(remediated — see log). Reads remain open to all signed-in users by design
(shared-workspace model). Residual considerations: any user can still read
every workflow, run, and artifact — fine for a single team, revisit for
multi-team tenancy; and runs/plan saves record `createdBy`/`savedBy` but
there is no per-mutation audit trail beyond that.

### SEC-H2 · Prompt injection has no output-side control

Workers ingest arbitrary web pages and social content; a hostile page can
steer tool use or smuggle content into reports. Current mitigations are
input-side (minimal harness tool grants, budgets) and human review of
reports. There is no Bedrock Guardrails (or equivalent) pass on worker and
report output, and per-task tool scoping is not runtime-enforced (AgentCore
D-24 — the service-side filter is broken, harnesses run `allowedTools: '*'`).
Combined, an injected worker can use any tool its harness carries and its
output flows unfiltered into the report. Add an output guardrail step and
track D-24 each AgentCore release.

### SEC-M1 · Wildcard CORS on the HTTP API

`AgenticApi` still defaults `allowOrigins: ['*']` (the artifacts bucket is
now scoped to CloudFront origins — see remediation log). Bearer-token auth
means CORS is not the authorization boundary, but a wildcard origin removes
a defense-in-depth layer against token-theft scenarios. Pass the CloudFront
origin as `corsOrigins`; note the same-stack circularity (the API is
created before the distribution), so this needs either a two-phase value, a
custom domain, or a `https://*.cloudfront.net` pattern if supported.

### SEC-M2 · No Content-Security-Policy on the SPA

The distribution now serves HSTS, `nosniff`, frame and referrer headers via
the managed security-headers policy (see remediation log), but no CSP.
DOMPurify remains the only XSS layer; a CSP (`script-src 'self'`,
`connect-src` API + Cognito endpoints) would make token theft via injected
script substantially harder — which matters because the ID token lives in
`sessionStorage`, readable by any script that does execute. Add a custom
`ResponseHeadersPolicy` with a tuned CSP.

### SEC-M3 · Authentication hardening

- The SPA calls Cognito with `USER_PASSWORD_AUTH` (password sent directly
  to Cognito over TLS). Acceptable; SRP (`USER_SRP_AUTH`) avoids
  transmitting the password at all and is the better default.
- No MFA and no Cognito threat protection (advanced security). Enable MFA
  at least for the `admin` group. (cdk-nag COG2 and COG8 are suppressed
  against this item.)
- Sessions are ID-token-only with ~1 h validity and no refresh token
  persisted — a security-positive trade (bounded token lifetime) with a UX
  cost; keep it deliberate.

### SEC-M4 · Dependency vulnerabilities and audit cadence

Resolved for the current tree (D-38). The open Dependabot updates
(`react-router` 7, `vite`, `dompurify`, `undici`, `zod` 4) were merged
together with `vitest` 5 and `aws-cdk-lib` 2.278, and `npm audit` dropped
from 2 critical, 7 high and 4 moderate findings to 2 low. The residual is
one advisory (GHSA-3924-r96c-gp9w) in the `minimatch` copy bundled inside
`aws-cdk-lib`, which an npm override cannot replace. Dependabot opens
security-update PRs on GitHub, but nothing fails a build when a new
advisory appears: add `npm audit --audit-level=high` to the CI pipeline
(shortlist item 4).

### SEC-M5 · Unmetered expensive endpoints

`POST /workflows/*/plan-drafts` and `/run` translate one HTTP request into
deep-model inference. Owner-gating (see remediation log) limits who can
trigger spend, but a single compromised owner/admin account can still
generate unbounded spend: no WAF, no route throttling. Rate-limit these
routes and alarm on drafting/run rates. The report chat (`POST
/runs/*/chat` and its streaming twin at `/chat/*` on the SPA distribution)
is open to every signed-in user by design and each turn re-sends the whole
transcript plus a character-budgeted report and task outputs to the
`report_chat` model; the org-level turn limit (default 100, hard cap 500)
bounds prompt size per conversation but not the number of conversations —
include both chat paths in the same throttling and alarms.

### SEC-L1 · `bedrock:InvokeModel` grant (resolved)

Resolved in D-38. Harness execution roles no longer allow
`bedrock:InvokeModel*` on `*`. They allow this account's inference profiles
and foundation models in the stack's region, and foundation models in other
regions only when called through one of those profiles. Provisioned
throughput, custom and imported models, and other accounts' profiles are no
longer reachable; a workload that needs one supplies its own execution
role. Residual, by design: any model reachable through the account's own
profiles stays invocable, because model ids are chosen at runtime (catalog
overrides, per-task overrides, planner-defined agents), so a per-model
allowlist at synth time would break them. The model catalog remains the
control on which models agents use.

### SEC-L2 · Browser tool egress is unbounded

The AgentCore managed browser will fetch any URL a worker chooses; isolation
is the service sandbox. There is no egress allowlist/denylist. For
production consider a fetch-policy prompt contract plus monitoring of
fetched domains from the runtime spans; an infrastructure-level allowlist
is not currently offered by the managed browser.

### SEC-L3 · Audit trail gaps

Settings changes record `updatedBy`/`updatedAt` (good), but plan saves,
runs, and deletions record at most `createdBy`. Partly improved (D-38): the
interpreter state machine now logs every execution without execution data,
and the HTTP API writes access logs with request metadata only. Still open:
Bedrock model-invocation logging is off; CloudTrail data events for the
artifacts bucket/table are not configured in-repo; and neither the
artifacts bucket nor the CloudFront distribution writes access logs, since
both need a dedicated log bucket (cdk-nag S1 and CFR3 are suppressed
against this item). Decide the audit posture before production.

### Accepted scanner findings

Findings that scanners report and that are accepted rather than fixed, with
the reason. ProtoShield's IAM least-privilege check (v0.18.0) is AI-driven
and has no suppression mechanism, so it reports these on every scan; its
severity for the same grant can differ between runs. Each grant also carries
a cdk-nag `AwsSolutions-IAM5` suppression with the same reason
(`examples/marketing-workflow/lib/nag-suppressions.ts`) and a justification
comment at the grant.

| Finding | Scanner and severity | Where | Why accepted | Revisit when |
|---|---|---|---|---|
| `xray:PutTraceSegments`, `PutTelemetryRecords`, `GetSamplingRules`, `GetSamplingTargets` on `*` | ProtoShield IAM least privilege, HIGH | Harness execution roles (`harness-agent.ts`) | No resource type exists for these actions, so `*` is the only valid resource. The only condition key, `logs:LogGeneratingResourceArns`, applies to Transaction Search span delivery, not this path. The grant writes telemetry and reads sampling rules; the worst case is junk traces, not data access. Removing it means losing tracing. | X-Ray adds resource-level permissions, or the platform moves to Transaction Search |
| `bedrock:ListFoundationModels` and `ListInferenceProfiles` on `*` | ProtoShield IAM least privilege, HIGH (MEDIUM in an earlier run) | API router (`agentic-api.ts`) | Read-only lists used to verify model ids when an admin edits the model catalog (D-20); they return model and profile names only. `ListFoundationModels` has no resource type. `ListInferenceProfiles` could be narrowed to the account's `inference-profile/*` and `application-inference-profile/*` ARNs in the region; that is a low-value change that has not been live-verified, so it stays on `*` (D-38). | Someone verifies the narrowed `ListInferenceProfiles` grant against D-20 checks on a test stack |
| `cloudwatch:PutMetricData` on `*` | ProtoShield IAM least privilege, MEDIUM | Harness execution roles | No resource type; conditioned to the `bedrock-agentcore` namespace | — |
| `bedrock-agentcore:ListMemories` on `*` | ProtoShield IAM least privilege, MEDIUM | Memory janitor | List action with no resource type | — |
| Browser and code-interpreter session actions on `*` | ProtoShield IAM least privilege, MEDIUM | Harnesses with those tools | The service generates session ids, so there is no ARN to scope to in advance | — |
| `bedrock:InvokeModel*` on `foundation-model/*` | ProtoShield IAM least privilege, MEDIUM | Harness execution roles | Models are chosen at runtime (catalog overrides, per-task overrides, planner-defined agents); see SEC-L1 and D-38 | — |
| `kms:GenerateDataKey*` | ProtoShield IAM least privilege, MEDIUM | Config-seeding custom resources (`agentic-foundation.ts`) | Scoped to the workload's own key. It mirrors CDK's `grantWriteData` for a table encrypted with a customer-managed key, which uses the same wildcard | — |
| Per-file license headers missing | ProtoShield license headers, HIGH | All source files | The repository is MIT-0 and licensed by the root `LICENSE` file (D-38) | — |

### Security fix priority

1. Output guardrails for worker/report content (SEC-H2).
2. WAF + route throttling on the two expensive endpoints (SEC-M5, with
   shortlist item 1).
3. CSP via a custom response-headers policy (SEC-M2) and API CORS
   tightening (SEC-M1).
4. Cognito MFA + SRP flow (SEC-M3).
5. Dependency audit gate in CI (SEC-M4); the upgrades themselves are done.
6. SEC-L items as the production checklist tail.

## Known service-dependency risks (live-verified)

Tracked here because they are AWS-side, not fixable in this repo:

| Behavior | Impact | Workaround in place |
|---|---|---|
| Harness `allowedTools` filter exposes zero tools when set (D-24) | Per-task tool scoping not runtime-enforced | `'*'` + validation/prompt-level scoping |
| Harness CFN handler fails tag-modifying updates ("Internal Failure") | Harness tags immutable post-create; stack tags unusable | Create-time tags only; README warning |
| CDK change-set diff/deploy false-negatives IAM tag-only changes | Silent no-op deploys | `--method=direct` when tags change |
| Managed memory defaults to actor-scoped SEMANTIC when unset | Cross-workflow context bleed | Explicit SUMMARIZATION-only default |
| `GetTemplate` mangles non-ASCII in returned templates | Confusing diffs during incident response | Compare via change sets, not GetTemplate |
| Runtime sessions are provisioned before their first invocation | First turn of a conversation, and one-shot drafts, carry provisioning latency | Session affinity per conversation thread (D-33); pre-warm considered, see [Performance Efficiency](#4-performance-efficiency) |

## Remediation log

Fixes applied after the initial review, with the residual noted where the
fix was partial:

| Original finding | Fix | Residual |
|---|---|---|
| SEC-H1: `savePlan`/`runNow`/`createPlanDraft`/`putSchedule` lacked owner checks | Shared `requireOwnerOrAdmin` guard on all spend/mutation routes | Reads remain open by design; no per-mutation audit trail (SEC-L4) |
| OpEx: alarms had no notification targets | Per-workload SNS alarm topic wired to both alarms; optional `alarmEmail` prop / `-c alarmEmail`; `AlarmTopicArn` output | Alarm coverage itself is still minimal (API 5xx, planner-job, throttling) |
| Log retention never-expire | 3-month retention on interpreter and API Lambdas | Tool Lambdas and harness runtime log groups still unbounded |
| Artifacts accrue forever | Lifecycle rules: noncurrent versions expire at 30 d, incomplete multipart uploads at 7 d | — |
| SEC-M1: wildcard CORS on bucket + API | Bucket CORS scoped to CloudFront origins (`artifactsCorsOrigins` override for custom domains) | API CORS still `'*'` (same-stack circularity) |
| SEC-M2: no security headers on the SPA | Managed `SECURITY_HEADERS` response policy (HSTS, nosniff, frame, referrer) on CloudFront | No CSP yet (needs tuned connect-src) |
| SEC-L1: `bedrock:InvokeModel*` on `*` | Scoped to the account's inference profiles and in-region foundation models; cross-region legs only through those profiles (D-38) | Any model reachable through the account's own profiles stays invocable (runtime model choice) |
| SEC-M4: dependency vulnerabilities | Dependabot updates merged; `vitest` 5 and `aws-cdk-lib` 2.278; `npm audit` from 2 critical / 7 high / 4 moderate to 2 low (D-38) | One bundled `minimatch` advisory in `aws-cdk-lib`; no CI audit gate |
| No IaC rule checks | cdk-nag `AwsSolutionsChecks` on every synth, path-scoped suppressions with reasons, `nag.test.ts` gate (D-38) | Suppressed items are owned by shortlist item 1, SEC-M3 and SEC-L3 |
| SEC-L3: no execution or API audit logs | Interpreter execution logs (no execution data) and HTTP API access logs, 3-month retention (D-38) | Model-invocation logging, CloudTrail data events, S3 and CloudFront access logs |
| Alarm topic accepted non-TLS publishes | TLS-only topic policy with a source-scoped Allow for CloudWatch (D-38) | — |
