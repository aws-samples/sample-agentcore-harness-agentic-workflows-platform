/**
 * Headless browser check of the dynamic-agent screens (D-34) against the
 * deployed marketing-workflow web app. Sibling of browser-smoke.mjs, which
 * does not reach these screens.
 *
 * Run: node scripts/browser-dynamic-agents.mjs
 *   APP_URL, API_URL            WebAppUrl and ApiUrl stack outputs
 *   ADMIN_USER, ADMIN_PASSWORD  a user in the Cognito 'admin' group
 *   MEMBER_USER, MEMBER_PASSWORD a user in no group
 *   PHASE      all (default) | plan | review | member | replan
 *   WORKFLOW_ID, RUN_ID         required by review/member when PHASE != all;
 *                               replan needs WORKFLOW_ID only
 *   EDIT_AGENT optional dynamic agent the replan phase edits (default: first)
 *   GOAL       optional goal override for the replan-each-run workflow
 *   SHOTS      screenshot folder (default /tmp/dynamic-agent-shots)
 *
 * Phases:
 *   plan   — admin: sign in; create a replan-each-run workflow; draft a plan
 *            with the planner; check every dynamic agent in the PlanEditor
 *            (name, basedOn badge, model, tools, prompt) against the draft
 *            the API returned; edit one agent's description and prompt; save;
 *            reopen "Edit plan" and confirm the edits persisted; Run now;
 *            wait for the run to reach a final state.
 *   review — admin: check run detail (succeeded, replanned, generated agents
 *            with tools, "· dynamic" worker labels, Promote control); promote
 *            a generated agent through PromoteDynamicAgentModal; confirm it
 *            in the Settings catalog.
 *   member — member: sign in; run detail shows the generated agents with no
 *            Promote control; workflow detail and Settings show no admin
 *            controls; a direct PUT to the catalog route returns 403.
 *   replan — admin, existing replan-each-run workflow (D-36): edit a saved
 *            dynamic agent's prompt, save, Run now, and check the run started
 *            from that saved version and kept the edit verbatim (R-1), the
 *            run-time plan label (R-2), planner attempts (R-3), the
 *            "Choose tools" placeholder in PlanEditor and the promote modal
 *            (cancelled, R-4), and the tables fitting with the drawer open
 *            (R-5). Not part of PHASE=all.
 *
 * Every phase fails on browser console errors. The workflow is left in place
 * (named "dyn-ui replan …"); no schedule is created.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`Set ${name} before running.`);
  return value;
};
const APP_URL = env('APP_URL');
const API_URL = env('API_URL');
const PHASE = env('PHASE', 'all');
const SHOTS = env('SHOTS', '/tmp/dynamic-agent-shots');
const DRAFT_TIMEOUT_MS = 6 * 60_000;
const RUN_TIMEOUT_MS = 25 * 60_000;
const GOAL =
  process.env.GOAL ??
  'Solera Estates is assessing two operational risks for its 2027 Barossa Shiraz release. ' +
    'Produce a short brief built from two independent specialist analyses that run in parallel: ' +
    '(1) a viticulture climate-risk specialist covering the heat, frost and bushfire smoke-taint outlook for the Barossa Valley; ' +
    '(2) a wine packaging sustainability specialist comparing lightweight glass, aluminium bottles and bag-in-box ' +
    'by carbon footprint and Australian retailer acceptance. No listed worker covers these specialisms, so define a ' +
    'dynamic agent for each, and give each only the tools it needs. Use exactly 2 research tasks plus the report. ' +
    'Keep research light: each task runs at most 2 web searches and writes about 400 words.';
mkdirSync(SHOTS, { recursive: true });

const checks = [];
const ids = { workflowId: process.env.WORKFLOW_ID, runId: process.env.RUN_ID };
let shotIndex = 0;

function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
}

async function shot(page, name) {
  shotIndex += 1;
  const file = `${SHOTS}/${PHASE}-${String(shotIndex).padStart(2, '0')}-${name}.png`;
  await page.screenshot({ path: file, fullPage: true });
  console.log(`  [shot] ${file}`);
  return file;
}

/** A browser context with console-error and failed-request capture. */
async function openSession(browser, label) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const errors = [];
  const failed = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text().slice(0, 300));
  });
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message.slice(0, 300)}`));
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? '';
    // Navigation aborts in-flight polls; that is not an app failure.
    if (!reason.includes('ERR_ABORTED')) {
      failed.push(`${request.method()} ${request.url()} → ${reason}`);
    }
  });
  return { context, page, errors, failed, label };
}

function reportConsole(session) {
  check(
    `${session.label}: no browser console errors`,
    session.errors.length === 0,
    session.errors.length ? session.errors.slice(0, 5).join(' | ') : '',
  );
  check(
    `${session.label}: no failed requests`,
    session.failed.length === 0,
    session.failed.slice(0, 5).join(' | '),
  );
}

async function signIn(page, username, password, label) {
  await page.goto(`${APP_URL}/login`, { waitUntil: 'networkidle' });
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 20_000 });
  check(`${label}: sign in`, true, username);
  await shot(page, `${label}-signed-in`);
}

/** Latest JSON body of a GET whose path ends with `suffix`. */
function captureJson(page, matcher) {
  const box = { value: undefined };
  page.on('response', async (response) => {
    if (response.request().method() !== 'GET' || !matcher(new URL(response.url()).pathname)) {
      return;
    }
    try {
      box.value = await response.json();
    } catch {
      // Non-JSON or aborted body: keep the previous value.
    }
  });
  return box;
}

/** The content region of the first ExpandableSection whose header has `text`. */
async function expandSection(page, text) {
  const header = page.locator('[aria-expanded][aria-controls]').filter({ hasText: text }).first();
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
  const id = await header.getAttribute('aria-controls');
  return { header, region: page.locator(`[id="${id}"]`) };
}

async function collapse(header) {
  if ((await header.getAttribute('aria-expanded')) === 'true') await header.click();
}

/** Check one dynamic agent's section in the PlanEditor against its definition. */
async function checkEditorAgent(page, agent) {
  const { header, region } = await expandSection(page, agent.name);
  const headerText = (await header.textContent()) ?? '';
  check(`PlanEditor ${agent.name}: name shown`, headerText.includes(agent.name));
  check(
    `PlanEditor ${agent.name}: basedOn badge`,
    agent.basedOn
      ? (await page.getByText(`derived from ${agent.basedOn}`).count()) > 0
      : !headerText.includes('derived from'),
    agent.basedOn ?? 'none (new agent)',
  );
  const nameValue = await region.locator('input').first().inputValue();
  check(`PlanEditor ${agent.name}: read-only name field`, nameValue === agent.name);
  const regionText = (await region.textContent()) ?? '';
  const modelLabel = agent.model ?? 'Dynamic agent default';
  check(`PlanEditor ${agent.name}: model`, regionText.includes(modelLabel), modelLabel);
  const tools = agent.tools ?? [];
  const missingTools = tools.filter((tool) => !regionText.includes(tool));
  check(
    `PlanEditor ${agent.name}: planner-chosen tools`,
    missingTools.length === 0 &&
      (agent.tools !== undefined || regionText.includes('No tool guidance')),
    agent.tools === undefined ? 'no tool guidance' : tools.join(', ') || 'no tools',
  );
  const promptValue = await region.locator('textarea').first().inputValue();
  check(`PlanEditor ${agent.name}: prompt`, promptValue === agent.prompt, `${agent.prompt.length} chars`);
  return { header, region };
}

async function phasePlan(browser) {
  console.log('PHASE plan (admin)');
  const session = await openSession(browser, 'admin plan');
  const { page } = session;
  const draftJob = captureJson(page, (path) => path.startsWith('/plan-drafts/'));
  try {
    await signIn(page, env('ADMIN_USER'), env('ADMIN_PASSWORD'), 'admin');

    const wfName = `dyn-ui replan ${new Date().toISOString().slice(0, 16)}`;
    await page.goto(`${APP_URL}/workflows`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Create workflow' }).first().click();
    await page.getByLabel('Name').fill(wfName);
    await page.getByLabel('Goal').fill(GOAL);
    await page.getByText('Replan each run', { exact: true }).click();
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.waitForURL(/\/workflows\/[0-9a-f-]+$/, { timeout: 20_000 });
    ids.workflowId = page.url().split('/').pop();
    console.log(`WORKFLOW_ID=${ids.workflowId}`);
    // The detail page loads after the redirect; wait for its Plan mode value.
    const planModeShown = await page
      .getByText('Replan each run', { exact: true })
      .waitFor({ timeout: 20_000 })
      .then(() => true)
      .catch(() => false);
    check('create replan-each-run workflow', planModeShown, wfName);
    await shot(page, 'workflow-created');

    await page.getByRole('button', { name: /Draft plan with planner/ }).click();
    await page.getByRole('button', { name: 'Save plan' }).waitFor({ timeout: DRAFT_TIMEOUT_MS });
    const job = draftJob.value;
    const draft = job?.draft;
    ids.draftJobId = job?.jobId;
    ids.draftAttempts = job?.attempts;
    console.log(`DRAFT_JOB=${job?.jobId} attempts=${job?.attempts}`);
    const agents = draft?.dynamicAgents ?? [];
    check('draft contains dynamic agents', agents.length > 0, agents.map((a) => a.name).join(', '));
    check(
      'PlanEditor shows the Dynamic agents section',
      (await page.getByRole('heading', { name: 'Dynamic agents' }).count()) > 0,
    );
    // Task 1 is expanded by default; collapse it so agent fields are unambiguous.
    for (const agent of agents) {
      const { header } = await checkEditorAgent(page, agent);
      await shot(page, `planeditor-${agent.name}`);
      await collapse(header);
    }
    for (const task of draft?.tasks ?? []) {
      if (agents.some((agent) => agent.name === task.worker)) {
        check(
          `PlanEditor task ${task.id}: worker labelled dynamic`,
          (await page.getByText(`worker: ${task.worker} (dynamic)`).count()) > 0,
          task.worker,
        );
      }
    }

    // Edit the first agent's description and prompt, then save.
    const target = agents[0];
    const marker = 'UI-EDIT: keep the analysis under 400 words.';
    const { header, region } = await expandSection(page, target.name);
    await region.locator('input').nth(1).fill(`${target.description ?? target.name} (edited in UI check)`);
    await region.locator('textarea').first().fill(`${target.prompt}\n${marker}`);
    await shot(page, 'planeditor-edited');
    await collapse(header);
    await page.getByRole('button', { name: 'Save plan' }).click();
    await page.getByText('Plan saved as v', { exact: false }).waitFor({ timeout: 20_000 });
    check('save edited plan', true);
    await shot(page, 'plan-saved');

    // Reopen the saved plan and confirm the edit persisted server-side.
    await page.getByRole('button', { name: 'Edit plan' }).click();
    const reopened = await expandSection(page, target.name);
    const savedPrompt = await reopened.region.locator('textarea').first().inputValue();
    const savedDescription = await reopened.region.locator('input').nth(1).inputValue();
    check(
      `edit persisted for ${target.name}`,
      savedPrompt.endsWith(marker) && savedDescription.endsWith('(edited in UI check)'),
    );
    await page.getByRole('button', { name: 'Discard' }).click();
    check(
      'saved plan lists its dynamic agents',
      (await page.getByRole('heading', { name: /Dynamic agents/ }).count()) > 0,
    );
    await shot(page, 'saved-plan-dynamic-agents');

    await page.getByRole('button', { name: 'Run now' }).click();
    await page.getByText('Run started', { exact: false }).waitFor({ timeout: 15_000 });
    await page.locator('a[href^="/runs/"]').first().waitFor({ timeout: 60_000 });
    await page.locator('a[href^="/runs/"]').first().click();
    await page.waitForURL(/\/runs\//, { timeout: 15_000 });
    ids.runId = page.url().split('/').pop();
    console.log(`RUN_ID=${ids.runId}`);
    await shot(page, 'run-started');
    console.log(`   waiting up to ${RUN_TIMEOUT_MS / 60_000} min for the run…`);
    await page
      .getByText(/All tasks finished|Finished with partial results|Run failed/)
      .first()
      .waitFor({ timeout: RUN_TIMEOUT_MS });
    check('run reached a final state', true, ids.runId);
    await shot(page, 'run-finished');
  } catch (error) {
    await shot(page, 'FAILURE');
    check('plan phase completed', false, error.message.split('\n')[0]);
  } finally {
    reportConsole(session);
    await session.context.close();
  }
}

/** Run detail: replanned flag, plan label, planner attempts, generated agents table, worker labels, Promote. */
async function checkRunDetail(page, body, { admin }) {
  const run = body?.run;
  check('run succeeded', run?.status === 'succeeded', run?.status);
  check('run detail: replanned at run time = yes', run?.replanned === true);
  const generated = run?.dynamicAgents ?? [];
  check('run detail: generated agents present', generated.length > 0, generated.map((a) => a.name).join(', '));
  check(
    'run detail: "Generated this run" section',
    (await page.getByRole('heading', { name: /Generated this run/ }).count()) > 0,
  );
  const pageText = (await page.locator('body').textContent()) ?? '';
  // R-2 / R-3 (D-36): the plan label names the run-time replan, and the
  // planner attempts are shown when the run recorded them.
  const planLabel = run?.startingPlanVersion
    ? `Generated at run time from saved v${run.startingPlanVersion}`
    : 'Generated at run time';
  check('run detail: plan labelled as generated at run time', pageText.includes(planLabel), planLabel);
  check(
    'run detail: planner attempts shown',
    run?.plannerAttempts === undefined || /Planner attempts\s*\d/.test(pageText),
    String(run?.plannerAttempts ?? 'not recorded'),
  );
  for (const agent of generated) {
    const tools = agent.tools === undefined ? 'no tool guidance' : agent.tools.join(', ') || 'no tools';
    check(
      `run detail: ${agent.name} listed with tools`,
      pageText.includes(agent.name) && pageText.includes(tools),
      tools,
    );
  }
  for (const [taskId, worker] of Object.entries(run?.taskWorkers ?? {})) {
    if (generated.some((agent) => agent.name === worker)) {
      check(
        `run detail: task ${taskId} labelled "${worker} · dynamic"`,
        pageText.includes(`${worker} · dynamic`),
      );
    }
  }
  const promoteCount = await page.getByRole('button', { name: 'Promote' }).count();
  check(
    admin ? 'run detail: admin sees Promote' : 'run detail: member sees no Promote',
    admin ? promoteCount === generated.length : promoteCount === 0,
    `${promoteCount} Promote control(s)`,
  );
  // R-5: at 1440 px with the report assistant drawer open, the Tasks and
  // Generated tables fit without a sideways scroll.
  const drawerOpen = (await page.getByRole('heading', { name: 'Ask the report' }).count()) > 0;
  const overflowing = await page.evaluate(() =>
    [...document.querySelectorAll('table')]
      // The Tasks and Generated tables only, not tables inside the report.
      .filter((table) => /Duration|Used by tasks/.test(table.querySelector('thead')?.textContent ?? ''))
      .map((table) => table.parentElement)
      .filter((wrapper) => wrapper && wrapper.scrollWidth > wrapper.clientWidth + 1)
      .map((wrapper) => `${wrapper.scrollWidth}>${wrapper.clientWidth}`),
  );
  check(
    'run detail: tables fit at 1440 px with the assistant drawer open',
    drawerOpen && overflowing.length === 0,
    drawerOpen ? overflowing.join(', ') || 'no sideways scroll' : 'drawer closed',
  );
  return generated;
}

/**
 * R-1..R-5 (D-36) on an existing replan-each-run workflow: edit a saved
 * dynamic agent's prompt in the UI, save, Run now, and confirm the run's
 * replanned plan kept the edit, the run detail labels, the "Choose tools"
 * placeholder, and that the tables fit with the drawer open. Promotes nothing.
 */
async function phaseReplan(browser) {
  console.log('PHASE replan (admin, existing workflow)');
  const session = await openSession(browser, 'admin replan');
  const { page } = session;
  const wfJson = captureJson(page, (path) => path === `/workflows/${ids.workflowId}`);
  try {
    await signIn(page, env('ADMIN_USER'), env('ADMIN_PASSWORD'), 'admin');
    await page.goto(`${APP_URL}/workflows/${ids.workflowId}`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Edit plan' }).waitFor({ timeout: 20_000 });
    const saved = wfJson.value;
    const savedAgents = saved?.plan?.dynamicAgents ?? [];
    check('workflow is replan-each-run', saved?.workflow?.planMode === 'replan-each-run');
    check('saved plan has dynamic agents', savedAgents.length > 0, savedAgents.map((a) => a.name).join(', '));
    check(
      'R-1: workflow page says the saved plan is each run\'s starting point',
      ((await page.locator('body').textContent()) ?? '').includes(
        'Each run replans starting from the latest saved plan',
      ),
    );
    await shot(page, 'workflow-before-edit');

    const target = savedAgents.find((a) => a.name === process.env.EDIT_AGENT) ?? savedAgents[0];
    // No date in the marker: the planner removes absolute dates from prompts
    // (D-22), which would count as a change. Earlier markers are replaced.
    const marker = `R1-EDIT ${Math.random().toString(36).slice(2, 8)}: open with a one-sentence summary.`;
    const basePrompt = target.prompt
      .split('\n')
      .filter((line) => !line.startsWith('R1-EDIT'))
      .join('\n');
    const editedPrompt = `${basePrompt}\n${marker}`;
    ids.editedAgent = target.name;
    await page.getByRole('button', { name: 'Edit plan' }).click();
    const { header, region } = await expandSection(page, target.name);
    const regionText = (await region.textContent()) ?? '';
    check('R-4: PlanEditor Tools placeholder is "Choose tools"', regionText.includes('Choose tools'));
    check(
      'R-4: PlanEditor Tools description says what the list means',
      regionText.includes('Guidance for the agent; the harness can reach every tool.'),
    );
    await region.locator('textarea').first().fill(editedPrompt);
    await shot(page, 'planeditor-r1-edit');
    await collapse(header);
    await page.getByRole('button', { name: 'Save plan' }).click();
    const toast = page.getByText(/Plan saved as v\d+/).first();
    await toast.waitFor({ timeout: 20_000 });
    const savedVersion = Number(((await toast.textContent()) ?? '').match(/v(\d+)/)?.[1]);
    ids.savedVersion = savedVersion;
    check('save edited plan', savedVersion > Number(saved?.workflow?.latestVersion ?? 0), `v${savedVersion}`);
    await shot(page, 'plan-saved-r1');

    const runHrefs = async () =>
      page.locator('a[href^="/runs/"]').evaluateAll((links) => links.map((a) => a.getAttribute('href')));
    const before = new Set(await runHrefs());
    await page.getByRole('button', { name: 'Run now' }).click();
    await page.getByText('Run started', { exact: false }).waitFor({ timeout: 15_000 });
    let href;
    for (let waited = 0; !href && waited < 90_000; waited += 3_000) {
      await page.waitForTimeout(3_000);
      href = (await runHrefs()).find((candidate) => !before.has(candidate));
    }
    if (!href) throw new Error('The new run did not appear in the runs list.');
    ids.runId = href.split('/').pop();
    console.log(`RUN_ID=${ids.runId}`);
    const runJson = captureJson(page, (path) => path === `/runs/${ids.runId}`);
    await page.goto(`${APP_URL}${href}`, { waitUntil: 'networkidle' });
    await shot(page, 'run-started-r1');
    console.log(`   waiting up to ${RUN_TIMEOUT_MS / 60_000} min for the run…`);
    await page
      .getByText(/All tasks finished|Finished with partial results|Run failed/)
      .first()
      .waitFor({ timeout: RUN_TIMEOUT_MS });
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: /Generated this run/ }).waitFor({ timeout: 20_000 });
    await page.waitForTimeout(2_000);

    const run = runJson.value?.run;
    const runAgent = (run?.dynamicAgents ?? []).find((a) => a.name === target.name);
    const change = (run?.dynamicAgentChanges ?? []).find((c) => c.name === target.name);
    check('R-1: run started from the edited saved plan', run?.startingPlanVersion === savedVersion, `v${run?.startingPlanVersion}`);
    check(
      'R-1: replanned plan kept the edited agent',
      runAgent !== undefined,
      (run?.dynamicAgents ?? []).map((a) => a.name).join(', '),
    );
    check(
      'R-1: replanned prompt carries the UI edit',
      runAgent?.prompt === editedPrompt,
      runAgent?.prompt?.includes(marker) ? 'marker present' : 'marker missing',
    );
    check(
      'R-1: replan reports the edited agent as kept',
      change === undefined,
      change ? `${change.change} ${(change.fields ?? []).join(', ')}` : 'not in dynamicAgentChanges',
    );
    check('R-3: planner attempts recorded', typeof run?.plannerAttempts === 'number', String(run?.plannerAttempts));
    await checkRunDetail(page, runJson.value, { admin: true });
    await shot(page, 'run-detail-r1-r5');

    // R-4 in PromoteDynamicAgentModal; cancel, so nothing is promoted.
    await page
      .locator('tr')
      .filter({ hasText: target.name })
      .getByRole('button', { name: 'Promote' })
      .first()
      .click();
    const modal = page.getByRole('dialog');
    await modal.getByText('Promote to the dynamic agent catalog').waitFor({ timeout: 10_000 });
    check('R-4: promote modal Tools placeholder is "Choose tools"', ((await modal.textContent()) ?? '').includes('Choose tools'));
    await shot(page, 'promote-modal-r4');
    await modal.getByRole('button', { name: 'Cancel' }).click();
  } catch (error) {
    await shot(page, 'FAILURE');
    check('replan phase completed', false, error.message.split('\n')[0]);
  } finally {
    reportConsole(session);
    await session.context.close();
  }
}

async function phaseReview(browser) {
  console.log('PHASE review (admin)');
  const session = await openSession(browser, 'admin review');
  const { page } = session;
  try {
    await signIn(page, env('ADMIN_USER'), env('ADMIN_PASSWORD'), 'admin');
    const runJson = captureJson(page, (path) => /^\/runs\/[^/]+$/.test(path));
    await page.goto(`${APP_URL}/runs/${ids.runId}`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: /Generated this run/ }).waitFor({ timeout: 20_000 });
    await page.waitForTimeout(2_000);
    const generated = await checkRunDetail(page, runJson.value, { admin: true });
    await shot(page, 'run-detail-admin');
    const agent = generated.find((a) => a.name === process.env.PROMOTE_AGENT) ?? generated[0];
    ids.promoted = agent?.name;
    const row = page.locator('tr').filter({ hasText: agent.name }).filter({ has: page.getByRole('button', { name: 'Promote' }) });
    await row.getByRole('button', { name: 'Promote' }).click();
    const modal = page.getByRole('dialog');
    await modal.getByText('Promote to the dynamic agent catalog').waitFor({ timeout: 10_000 });
    const modalName = await modal.locator('input').first().inputValue();
    const modalPrompt = await modal.locator('textarea').first().inputValue();
    const modalText = (await modal.textContent()) ?? '';
    check('promote modal: prefilled name', modalName === agent.name, agent.name);
    check('promote modal: prefilled prompt', modalPrompt === agent.prompt);
    check(
      'promote modal: prefilled model and tools',
      modalText.includes(agent.model ?? 'Dynamic agent default') &&
        (agent.tools ?? []).every((tool) => modalText.includes(tool)),
    );
    await shot(page, 'promote-modal');
    await modal.getByRole('button', { name: 'Promote to catalog' }).click();
    await page.getByText(`Promoted "${agent.name}"`, { exact: false }).waitFor({ timeout: 20_000 });
    check('promote as admin', true, agent.name);
    await shot(page, 'promoted');

    await page.goto(`${APP_URL}/settings`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: /Dynamic agent catalog/ }).waitFor({ timeout: 20_000 });
    const catalogRow = page.locator('tr').filter({ hasText: agent.name });
    const rowText = (await catalogRow.first().textContent().catch(() => '')) ?? '';
    check(
      'Settings: promoted agent in the catalog',
      (await catalogRow.count()) > 0 && rowText.includes('v1'),
      rowText.replace(/\s+/g, ' ').slice(0, 160),
    );
    await catalogRow.first().scrollIntoViewIfNeeded();
    await shot(page, 'settings-catalog');
  } catch (error) {
    await shot(page, 'FAILURE');
    check('review phase completed', false, error.message.split('\n')[0]);
  } finally {
    reportConsole(session);
    await session.context.close();
  }
}

async function phaseMember(browser) {
  console.log('PHASE member');
  const session = await openSession(browser, 'member');
  const { page } = session;
  try {
    await signIn(page, env('MEMBER_USER'), env('MEMBER_PASSWORD'), 'member');
    const runJson = captureJson(page, (path) => /^\/runs\/[^/]+$/.test(path));
    await page.goto(`${APP_URL}/runs/${ids.runId}`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: /Generated this run/ }).waitFor({ timeout: 20_000 });
    // Settings load separately; give the admin-gated column time to (not) render.
    await page.waitForTimeout(2_000);
    const generated = await checkRunDetail(page, runJson.value, { admin: false });
    await shot(page, 'run-detail-member');

    await page.goto(`${APP_URL}/workflows/${ids.workflowId}`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: /Dynamic agents/ }).waitFor({ timeout: 20_000 });
    await page.waitForTimeout(2_000);
    check(
      'workflow detail: member sees no Promote',
      (await page.getByRole('button', { name: 'Promote' }).count()) === 0,
    );
    await shot(page, 'workflow-detail-member');

    await page.goto(`${APP_URL}/settings`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: /Dynamic agent catalog/ }).waitFor({ timeout: 20_000 });
    check(
      'Settings: member sees no catalog Edit/Retire',
      (await page.locator('tr').getByRole('button', { name: /^(Edit|Retire|Restore)$/ }).count()) === 0,
    );
    await shot(page, 'settings-member');

    // The server must refuse a member promotion even without the UI.
    const candidate = generated.find((agent) => agent.name !== process.env.PROMOTE_AGENT) ?? generated[0];
    const status = await page.evaluate(
      async ({ apiUrl, workflowId, runId, agent }) => {
        const raw = sessionStorage.getItem('agentic.idToken');
        const token = raw ? JSON.parse(raw).token : '';
        const response = await fetch(
          `${apiUrl}/settings/dynamic-agents/${encodeURIComponent(agent.name)}`,
          {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt: agent.prompt,
              ...(agent.tools ? { tools: agent.tools } : {}),
              source: { workflowId, runId, agentName: agent.name },
            }),
          },
        );
        return response.status;
      },
      { apiUrl: API_URL, workflowId: ids.workflowId, runId: ids.runId, agent: candidate },
    );
    check('API: member promotion refused (403)', status === 403, `HTTP ${status}`);
  } catch (error) {
    await shot(page, 'FAILURE');
    check('member phase completed', false, error.message.split('\n')[0]);
  } finally {
    // The 403 probe is expected to log a console error for the refused fetch.
    session.errors = session.errors.filter((text) => !text.includes('403'));
    reportConsole(session);
    await session.context.close();
  }
}

const browser = await chromium.launch();
try {
  if (PHASE === 'all' || PHASE === 'plan') await phasePlan(browser);
  if (PHASE === 'replan') {
    if (!ids.workflowId) throw new Error('Set WORKFLOW_ID for PHASE=replan.');
    await phaseReplan(browser);
  }
  if (!['plan', 'replan'].includes(PHASE) && (!ids.workflowId || !ids.runId)) {
    throw new Error('Set WORKFLOW_ID and RUN_ID (or run PHASE=all).');
  }
  if (PHASE === 'all' || PHASE === 'review') await phaseReview(browser);
  if (PHASE === 'all' || PHASE === 'member') await phaseMember(browser);
} finally {
  await browser.close();
  const failed = checks.filter((entry) => !entry.ok);
  writeFileSync(`${SHOTS}/${PHASE}-checks.json`, JSON.stringify({ ids, checks }, null, 2));
  console.log(`\nRESULT: ${failed.length === 0 ? 'PASS' : `FAIL (${failed.length} check(s))`}`);
  console.log(JSON.stringify(ids));
  if (failed.length > 0) process.exitCode = 1;
}
