import { describe, expect, it } from 'vitest';
import {
  buildCorrectiveFeedback,
  composeDynamicSystemPrompt,
  containsAbsoluteDateReference,
  diffDynamicAgents,
  parsePlanDocument,
  resolvePlanAgent,
  validateDynamicAgentDefinition,
  validatePlanAgainstCatalog,
  type DynamicAgentPolicy,
  type PlanDocument,
} from '../src/plan';
import { HarnessConfigSchema } from '../src/harness-config';

const validPlan = {
  version: 1,
  goal: 'Research sparkling wine category trends for the spring campaign',
  tasks: [
    {
      id: 't1',
      name: 'web_research_trends',
      worker: 'web_research',
      allowedTools: ['tavily_search', 'browser_fetch_url'],
      prompt: 'Research current sparkling wine category trends.',
      dependsOn: [],
    },
    {
      id: 't2',
      name: 'producer_financials',
      worker: 'data_analysis',
      allowedTools: ['currency_rates'],
      prompt: 'Analyse producer pricing and FX context.',
      dependsOn: [],
    },
    {
      id: 't3',
      name: 'news_synthesis',
      worker: 'web_research',
      allowedTools: ['news_search'],
      prompt: 'Summarise recent coverage building on t1 findings.',
      dependsOn: ['t1'],
    },
  ],
  report: {
    worker: 'report_generator',
    format: 'markdown',
    instructions: 'Assemble a board-ready market brief.',
  },
};

describe('parsePlanDocument', () => {
  it('accepts a valid plan object', () => {
    const result = parsePlanDocument(validPlan);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.plan.tasks).toHaveLength(3);
    }
  });

  it('accepts a valid plan as a JSON string (planner text output)', () => {
    const result = parsePlanDocument(JSON.stringify(validPlan));
    expect(result.ok).toBe(true);
  });

  it('applies defaults for allowedTools and dependsOn', () => {
    const minimal = {
      version: 1,
      goal: 'g',
      tasks: [{ id: 't1', name: 'n', worker: 'w', prompt: 'p' }],
      report: { worker: 'r', instructions: 'i' },
    };
    const result = parsePlanDocument(minimal);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.plan.tasks[0]?.allowedTools).toEqual([]);
      expect(result.plan.tasks[0]?.dependsOn).toEqual([]);
      expect(result.plan.report.format).toBe('markdown');
    }
  });

  it('rejects non-JSON text with a clear issue', () => {
    const result = parsePlanDocument('here is your plan!');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues[0]).toContain('not valid JSON');
    }
  });

  it('rejects duplicate task ids', () => {
    const dupe = {
      ...validPlan,
      tasks: [validPlan.tasks[0], validPlan.tasks[0]],
    };
    const result = parsePlanDocument(dupe);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.join('\n')).toContain('duplicate task id');
    }
  });

  it('rejects unknown dependencies', () => {
    const broken = {
      ...validPlan,
      tasks: [{ ...validPlan.tasks[0], dependsOn: ['nope'] }],
    };
    const result = parsePlanDocument(broken);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.join('\n')).toContain('unknown task "nope"');
    }
  });

  it('rejects dependency cycles', () => {
    const cyclic = {
      ...validPlan,
      tasks: [
        { ...validPlan.tasks[0], id: 'a', dependsOn: ['b'] },
        { ...validPlan.tasks[1], id: 'b', dependsOn: ['a'] },
      ],
    };
    const result = parsePlanDocument(cyclic);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.join('\n')).toContain('cycle');
    }
  });

  it('rejects unsupported schema versions', () => {
    const result = parsePlanDocument({ ...validPlan, version: 2 });
    expect(result.ok).toBe(false);
  });

  it('rejects a plan without a report section', () => {
    const { report: _report, ...withoutReport } = validPlan;
    const result = parsePlanDocument(withoutReport);
    expect(result.ok).toBe(false);
  });
});

describe('buildCorrectiveFeedback', () => {
  it('lists every issue as a bullet for the planner retry prompt', () => {
    const feedback = buildCorrectiveFeedback(['tasks: cycle', 'goal: too long']);
    expect(feedback).toContain('- tasks: cycle');
    expect(feedback).toContain('- goal: too long');
    expect(feedback).toContain('ONLY the corrected JSON');
  });
});

describe('HarnessConfigSchema', () => {
  it('accepts a gateway-tooled worker config', () => {
    const parsed = HarnessConfigSchema.parse({
      name: 'web_research',
      instructions: 'You research the web.',
      tools: [
        {
          type: 'agentcore_gateway',
          gatewayArn:
            'arn:aws:bedrock-agentcore:ap-southeast-2:123456789012:gateway/g-1',
        },
        { type: 'agentcore_browser' },
      ],
      memory: { enabled: true },
    });
    expect(parsed.tools).toHaveLength(2);
    expect(parsed.memory?.strategies).toEqual(['SEMANTIC']);
  });

  it('rejects invalid harness names', () => {
    expect(() =>
      HarnessConfigSchema.parse({ name: '9bad name!', instructions: 'x' }),
    ).toThrow();
  });

  it('rejects timeouts above the 1-hour platform cap', () => {
    expect(() =>
      HarnessConfigSchema.parse({
        name: 'ok',
        instructions: 'x',
        limits: { timeoutSeconds: 3_601 },
      }),
    ).toThrow();
  });
});

describe('validatePlanAgainstCatalog', () => {
  const catalog = [
    { name: 'web_research', tools: ['tavily_search', 'news_search'] },
    { name: 'report_generator', tools: [] },
  ];
  const plan = parsePlanDocument({
    version: 1,
    goal: 'g',
    tasks: [
      {
        id: 't1',
        name: 'n',
        worker: 'web_research',
        allowedTools: ['tavily_search'],
        prompt: 'p',
      },
    ],
    report: { worker: 'report_generator', instructions: 'i' },
  });

  it('passes a plan whose workers and tools are all registered', () => {
    if (!plan.ok) throw new Error('fixture invalid');

    expect(validatePlanAgainstCatalog(plan.plan, catalog)).toEqual([]);
  });

  it('flags invented tool names with the worker real tool list (D-14)', () => {
    if (!plan.ok) throw new Error('fixture invalid');

    const bad = {
      ...plan.plan,
      tasks: [{ ...plan.plan.tasks[0]!, allowedTools: ['web_search'] }],
    };
    const issues = validatePlanAgainstCatalog(bad, catalog);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('web_search');
    expect(issues[0]).toContain('tavily_search');
  });

  it('flags unknown workers including the report worker', () => {
    if (!plan.ok) throw new Error('fixture invalid');

    const bad = {
      ...plan.plan,
      report: { ...plan.plan.report, worker: 'ghost' },
    };
    const issues = validatePlanAgainstCatalog(bad, catalog);
    expect(issues.join('\n')).toContain('unknown worker "ghost"');
  });

  describe('model catalog (per-task modelOverride)', () => {
    const models = [
      { modelId: 'profile/haiku', description: 'fast' },
      { modelId: 'profile/sonnet', description: 'balanced' },
    ];

    it('accepts a modelOverride listed in the model catalog', () => {
      if (!plan.ok) throw new Error('fixture invalid');

      const withOverride = {
        ...plan.plan,
        tasks: [{ ...plan.plan.tasks[0]!, modelOverride: 'profile/haiku' }],
      };
      expect(validatePlanAgainstCatalog(withOverride, catalog, models)).toEqual([]);
    });

    it('flags an invented model id with the available list', () => {
      if (!plan.ok) throw new Error('fixture invalid');

      const bad = {
        ...plan.plan,
        tasks: [{ ...plan.plan.tasks[0]!, modelOverride: 'claude-imaginary' }],
      };
      const issues = validatePlanAgainstCatalog(bad, catalog, models);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toContain('claude-imaginary');
      expect(issues[0]).toContain('profile/haiku');
    });

    it('forbids overrides entirely when the catalog is empty', () => {
      if (!plan.ok) throw new Error('fixture invalid');

      const bad = {
        ...plan.plan,
        tasks: [{ ...plan.plan.tasks[0]!, modelOverride: 'profile/haiku' }],
      };
      const issues = validatePlanAgainstCatalog(bad, catalog, []);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toContain('omit modelOverride');
    });

    it('skips the check when no model catalog is provided (backwards compatible)', () => {
      if (!plan.ok) throw new Error('fixture invalid');

      const withOverride = {
        ...plan.plan,
        tasks: [{ ...plan.plan.tasks[0]!, modelOverride: 'anything-goes' }],
      };
      expect(validatePlanAgainstCatalog(withOverride, catalog)).toEqual([]);
    });
  });

  describe('literal calendar dates in task prompts (D-22)', () => {
    it('flags a "Weekday, Month D, YYYY" date frozen into a task prompt', () => {
      if (!plan.ok) throw new Error('fixture invalid');

      const bad = {
        ...plan.plan,
        tasks: [
          {
            ...plan.plan.tasks[0]!,
            prompt:
              "Today's date is Monday, August 31, 2026. Research the last 3 months of pricing.",
          },
        ],
      };
      const issues = validatePlanAgainstCatalog(bad, catalog);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toContain('tasks.t1.prompt');
      expect(issues[0]).toContain('literal calendar date');
    });

    it('flags an ISO date frozen into the report instructions', () => {
      if (!plan.ok) throw new Error('fixture invalid');

      const bad = {
        ...plan.plan,
        report: { ...plan.plan.report, instructions: 'Dated as of 2026-08-31.' },
      };
      const issues = validatePlanAgainstCatalog(bad, catalog);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toContain('report.instructions');
    });

    it('accepts relative recency phrasing with no absolute date', () => {
      if (!plan.ok) throw new Error('fixture invalid');

      const ok = {
        ...plan.plan,
        tasks: [
          {
            ...plan.plan.tasks[0]!,
            prompt:
              'Research pricing trends over the last 3 months and the most recent quarter.',
          },
        ],
      };
      expect(validatePlanAgainstCatalog(ok, catalog)).toEqual([]);
    });
  });
});

describe('containsAbsoluteDateReference', () => {
  it.each([
    "Today's date is Monday, August 31, 2026.",
    'The report is due August 31, 2026.',
    'Filed on 31 August 2026 for review.',
    'Data as of 2026-08-31.',
  ])('detects an absolute date in: %s', (text) => {
    expect(containsAbsoluteDateReference(text)).toBe(true);
  });

  it.each([
    'Research the last 3 months of pricing trends.',
    'Summarise the most recent quarter for the business.',
    'Cover calendar year performance without naming the year.',
    'Task 4 depends on task 3 for its input.',
  ])('does not flag relative or unrelated text: %s', (text) => {
    expect(containsAbsoluteDateReference(text)).toBe(false);
  });
});

describe('dynamic agents', () => {
  const systemCatalog = [
    { name: 'web_research', tools: ['tavily_search', 'news_search'] },
    { name: 'report_generator', tools: [] },
  ];
  const dynamicTools = [
    'tavily_search',
    'tavily_extract',
    'news_search',
    'social_search',
    'currency_rates',
    'browser',
    'code_interpreter',
  ];
  const models = [{ modelId: 'profile/haiku' }, { modelId: 'profile/sonnet' }];
  const policy = (overrides: Partial<DynamicAgentPolicy> = {}): DynamicAgentPolicy => ({
    promoted: [],
    tools: dynamicTools,
    checkClashes: true,
    workflowId: 'wf-1',
    ...overrides,
  });
  const dynamicPlanInput = {
    version: 1,
    goal: 'g',
    dynamicAgents: [
      {
        name: 'pricing_analyst',
        description: 'Compares retail prices.',
        tools: ['tavily_search', 'code_interpreter'],
        prompt: 'Analyse prices.',
      },
      {
        name: 'trend_scout',
        basedOn: 'web_research',
        model: 'profile/haiku',
        tools: ['browser'],
        prompt: 'Scout trends over the last 3 months.',
      },
    ],
    tasks: [
      { id: 't1', name: 'n1', worker: 'pricing_analyst', prompt: 'p' },
      { id: 't2', name: 'n2', worker: 'trend_scout', prompt: 'p' },
      {
        id: 't3',
        name: 'n3',
        worker: 'web_research',
        allowedTools: ['tavily_search'],
        prompt: 'p',
        dependsOn: ['t1', 't2'],
      },
    ],
    report: { worker: 'report_generator', instructions: 'i' },
  };
  function parse(input: unknown): PlanDocument {
    const result = parsePlanDocument(input);
    if (!result.ok) throw new Error(result.issues.join('\n'));
    return result.plan;
  }
  function issuesOf(input: unknown): string[] {
    const result = parsePlanDocument(input);
    if (result.ok) throw new Error('expected a schema failure');
    return result.issues;
  }
  type Agent = (typeof dynamicPlanInput.dynamicAgents)[number] & Record<string, unknown>;
  function withAgent(index: number, patch: Partial<Agent>) {
    return {
      ...dynamicPlanInput,
      dynamicAgents: dynamicPlanInput.dynamicAgents.map((agent, i) =>
        i === index ? { ...agent, ...patch } : agent,
      ),
    };
  }
  /** Renames agent `index` and points every task that used it at the new name. */
  function renameAgent(index: number, name: string) {
    const old = dynamicPlanInput.dynamicAgents[index]!.name;
    const base = withAgent(index, { name });
    return {
      ...base,
      tasks: base.tasks.map((task) => (task.worker === old ? { ...task, worker: name } : task)),
    };
  }

  describe('schema', () => {
    it('round-trips a legacy plan without adding a dynamicAgents key', () => {
      const first = parse(validPlan);
      expect('dynamicAgents' in first).toBe(false);
      const second = parse(JSON.parse(JSON.stringify(first)));
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    });

    it('accepts a plan with two dynamic agents, one specialising a system worker', () => {
      const plan = parse(dynamicPlanInput);
      expect(plan.dynamicAgents).toHaveLength(2);
      expect(plan.dynamicAgents![1]!.basedOn).toBe('web_research');
      expect(plan.dynamicAgents![0]!.tools).toEqual(['tavily_search', 'code_interpreter']);
    });

    it('rejects duplicate dynamic agent names', () => {
      const input = {
        ...dynamicPlanInput,
        dynamicAgents: [
          ...dynamicPlanInput.dynamicAgents,
          { name: 'pricing_analyst', prompt: 'Again.' },
        ],
      };
      expect(issuesOf(input)).toContain(
        'dynamicAgents.2.name: duplicate dynamic agent name "pricing_analyst"',
      );
    });

    it('rejects a dynamic agent no task uses, even when task ids repeat', () => {
      const input = {
        ...dynamicPlanInput,
        dynamicAgents: [...dynamicPlanInput.dynamicAgents, { name: 'idle', prompt: 'Nothing.' }],
        tasks: [...dynamicPlanInput.tasks, { ...dynamicPlanInput.tasks[0]!, id: 't1' }],
      };
      const issues = issuesOf(input);
      expect(issues).toContain(
        'dynamicAgents.2: "idle" is not used by any task — remove it or assign it to a task',
      );
      expect(issues).toContain('tasks.3.id: duplicate task id "t1"');
    });

    it('rejects more than 25 dynamic agents', () => {
      const agents = Array.from({ length: 26 }, (_, i) => ({
        name: `agent_${i}`,
        prompt: 'p',
      }));
      const issues = issuesOf({ ...dynamicPlanInput, dynamicAgents: agents });
      expect(issues.some((issue) => issue.startsWith('dynamicAgents:') && issue.includes('25'))).toBe(
        true,
      );
    });

    it.each(['Pricing', 'pricing-analyst', '1agent', 'a'.repeat(41)])(
      'rejects the dynamic agent name %s',
      (name) => {
        const issues = issuesOf(renameAgent(0, name));
        expect(issues.some((issue) => issue.startsWith('dynamicAgents.0.name:'))).toBe(true);
      },
    );

    it('rejects more than 16 tools on a dynamic agent', () => {
      const tools = Array.from({ length: 17 }, (_, i) => `tool_${i}`);
      const issues = issuesOf(withAgent(0, { tools }));
      expect(issues.some((issue) => issue.startsWith('dynamicAgents.0.tools:'))).toBe(true);
    });
  });

  describe('validatePlanAgainstCatalog with a dynamic policy', () => {
    it('accepts a valid dynamic plan, including browser and code_interpreter tools', () => {
      expect(
        validatePlanAgainstCatalog(parse(dynamicPlanInput), systemCatalog, models, policy()),
      ).toEqual([]);
    });

    it('keeps the legacy output when no policy is passed and the plan has no dynamic agents', () => {
      const plan = parse({
        ...validPlan,
        tasks: [{ ...validPlan.tasks[0]!, worker: 'ghost' }],
      });
      expect(validatePlanAgainstCatalog(plan, systemCatalog)).toEqual([
        'tasks.t1.worker: unknown worker "ghost" (available: web_research, report_generator)',
      ]);
    });

    it('reports the feature as off and leaves inline names unresolvable without a policy', () => {
      const issues = validatePlanAgainstCatalog(parse(dynamicPlanInput), systemCatalog, models);
      expect(issues).toEqual([
        'dynamicAgents: dynamic agents are not enabled in this deployment — assign every task to a listed worker and remove "dynamicAgents"',
        'tasks.t1.worker: unknown worker "pricing_analyst" (available: web_research, report_generator)',
        'tasks.t2.worker: unknown worker "trend_scout" (available: web_research, report_generator)',
      ]);
    });

    it('flags a name that clashes with a system worker', () => {
      const issues = validatePlanAgainstCatalog(
        parse(renameAgent(0, 'report_generator')),
        systemCatalog,
        models,
        policy(),
      );
      expect(issues).toEqual([
        'dynamicAgents.report_generator.name: "report_generator" clashes with a system worker — pick another name',
      ]);
    });

    it.each(['planner', 'report_chat', 'dynamic_agent', 'deck_generator'])(
      'flags a name that clashes with the reserved name %s',
      (name) => {
        const issues = validatePlanAgainstCatalog(
          parse(renameAgent(0, name)),
          systemCatalog,
          models,
          policy(),
        );
        expect(issues).toEqual([
          `dynamicAgents.${name}.name: "${name}" clashes with a reserved agent name — pick another name`,
        ]);
      },
    );

    it('flags a name that clashes with a catalog agent from another workflow', () => {
      const issues = validatePlanAgainstCatalog(
        parse(dynamicPlanInput),
        systemCatalog,
        models,
        policy({
          promoted: [
            { name: 'pricing_analyst', kind: 'promoted', source: { workflowId: 'wf-other' } },
          ],
        }),
      );
      expect(issues).toEqual([
        'dynamicAgents.pricing_analyst.name: "pricing_analyst" clashes with a catalog agent — pick another name',
      ]);
    });

    it('exempts a catalog agent promoted from the workflow being validated', () => {
      expect(
        validatePlanAgainstCatalog(
          parse(dynamicPlanInput),
          systemCatalog,
          models,
          policy({
            promoted: [
              { name: 'pricing_analyst', kind: 'promoted', source: { workflowId: 'wf-1' } },
            ],
          }),
        ),
      ).toEqual([]);
    });

    it('skips clash checks when checkClashes is false (run time)', () => {
      expect(
        validatePlanAgainstCatalog(
          parse(renameAgent(0, 'report_generator')),
          systemCatalog,
          models,
          policy({
            checkClashes: false,
            promoted: [{ name: 'trend_scout', kind: 'promoted', source: { workflowId: 'x' } }],
          }),
        ),
      ).toEqual([]);
    });

    it.each(['planner', 'pricing_analyst', 'ghost'])(
      'rejects basedOn "%s" (not a system worker)',
      (basedOn) => {
        const issues = validatePlanAgainstCatalog(
          parse(withAgent(1, { basedOn })),
          systemCatalog,
          models,
          policy({ promoted: [{ name: 'ghost', kind: 'promoted' }] }),
        );
        expect(issues).toEqual([
          `dynamicAgents.trend_scout.basedOn: "${basedOn}" is not a system worker (system workers: web_research, report_generator)`,
        ]);
      },
    );

    it('checks the model against the model catalog like modelOverride', () => {
      const plan = parse(withAgent(1, { model: 'claude-imaginary' }));
      expect(validatePlanAgainstCatalog(plan, systemCatalog, models, policy())).toEqual([
        'dynamicAgents.trend_scout.model: unknown model "claude-imaginary" (available: profile/haiku, profile/sonnet)',
      ]);
      expect(validatePlanAgainstCatalog(plan, systemCatalog, [], policy())).toEqual([
        'dynamicAgents.trend_scout.model: unknown model "claude-imaginary" (available: none — omit model)',
      ]);
      expect(validatePlanAgainstCatalog(plan, systemCatalog, undefined, policy())).toEqual([]);
    });

    it('rejects tools outside the dynamic tool set', () => {
      const plan = parse(withAgent(0, { tools: ['web_search', 'browser', 'web_search'] }));
      expect(validatePlanAgainstCatalog(plan, systemCatalog, models, policy())).toEqual([
        'dynamicAgents.pricing_analyst.tools: unknown tool(s) "web_search" (tools available to dynamic agents: tavily_search, tavily_extract, news_search, social_search, currency_rates, browser, code_interpreter)',
      ]);
      const issues = validatePlanAgainstCatalog(
        parse(dynamicPlanInput),
        systemCatalog,
        models,
        policy({ tools: [] }),
      );
      expect(issues).toEqual([
        'dynamicAgents.pricing_analyst.tools: unknown tool(s) "tavily_search", "code_interpreter" (tools available to dynamic agents: none)',
        'dynamicAgents.trend_scout.tools: unknown tool(s) "browser" (tools available to dynamic agents: none)',
      ]);
    });

    it('accepts an empty tools list and an absent one', () => {
      const plan = parse({
        ...dynamicPlanInput,
        dynamicAgents: [
          { ...dynamicPlanInput.dynamicAgents[0]!, tools: [] },
          { name: 'trend_scout', prompt: 'p' },
        ],
      });
      expect(validatePlanAgainstCatalog(plan, systemCatalog, models, policy({ tools: [] }))).toEqual(
        [],
      );
    });

    it('rejects allowedTools on a task that uses a dynamic agent', () => {
      const input = {
        ...dynamicPlanInput,
        tasks: dynamicPlanInput.tasks.map((task) =>
          task.id === 't1' ? { ...task, allowedTools: ['tavily_search'] } : task,
        ),
      };
      expect(validatePlanAgainstCatalog(parse(input), systemCatalog, models, policy())).toEqual([
        'tasks.t1.allowedTools: "pricing_analyst" is a dynamic agent — leave allowedTools empty and list the agent\'s tools in its "tools" instead',
      ]);
    });

    describe('promoted catalog agents', () => {
      const promotedPlan = parse({
        ...validPlan,
        tasks: [{ id: 't1', name: 'n', worker: 'catalog_pricer', prompt: 'p' }],
      });
      const promoted = [
        {
          name: 'catalog_pricer',
          tools: ['tavily_search'],
          kind: 'promoted' as const,
          source: { workflowId: 'wf-9' },
        },
      ];

      it('resolves a task worker to an active promoted agent', () => {
        expect(
          validatePlanAgainstCatalog(promotedPlan, systemCatalog, models, policy({ promoted })),
        ).toEqual([]);
      });

      it('rejects allowedTools on a task that uses a promoted agent', () => {
        const plan = {
          ...promotedPlan,
          tasks: [{ ...promotedPlan.tasks[0]!, allowedTools: ['tavily_search'] }],
        };
        expect(validatePlanAgainstCatalog(plan, systemCatalog, models, policy({ promoted }))).toEqual([
          'tasks.t1.allowedTools: "catalog_pricer" is a catalog dynamic agent with its own tools — leave allowedTools empty',
        ]);
      });

      it('lists system, inline and catalog names for an unknown worker', () => {
        const plan = parse(dynamicPlanInput);
        const bad = {
          ...plan,
          tasks: plan.tasks.map((task) =>
            task.id === 't3' ? { ...task, worker: 'ghost', allowedTools: [] } : task,
          ),
        };
        expect(validatePlanAgainstCatalog(bad, systemCatalog, models, policy({ promoted }))).toEqual([
          'tasks.t3.worker: unknown worker "ghost" (available: web_research, report_generator; dynamic agents in this plan: pricing_analyst, trend_scout; catalog agents: catalog_pricer)',
        ]);
        expect(
          validatePlanAgainstCatalog(
            { ...promotedPlan, tasks: [{ ...promotedPlan.tasks[0]!, worker: 'ghost' }] },
            systemCatalog,
            models,
            policy(),
          ),
        ).toEqual([
          'tasks.t1.worker: unknown worker "ghost" (available: web_research, report_generator; dynamic agents in this plan: none; catalog agents: none)',
        ]);
      });
    });

    it('flags a literal calendar date in a dynamic agent prompt', () => {
      const plan = parse(withAgent(1, { prompt: 'Cover news since August 31, 2026.' }));
      const issues = validatePlanAgainstCatalog(plan, systemCatalog, models, policy());
      expect(issues).toHaveLength(1);
      expect(issues[0]).toContain('dynamicAgents.trend_scout.prompt: contains a literal calendar date');
    });

    it('keeps the report worker system-only', () => {
      const plan = parse({
        ...dynamicPlanInput,
        report: { worker: 'pricing_analyst', instructions: 'i' },
      });
      expect(validatePlanAgainstCatalog(plan, systemCatalog, models, policy())).toEqual([
        'report.worker: unknown worker "pricing_analyst" (available: web_research, report_generator)',
      ]);
    });
  });

  describe('validateDynamicAgentDefinition', () => {
    const ctx = {
      label: 'catalog_pricer',
      systemNames: ['web_research'],
      tools: ['tavily_search', 'browser'],
      modelCatalog: models,
    };

    it('accepts a valid definition', () => {
      expect(
        validateDynamicAgentDefinition(
          { basedOn: 'web_research', model: 'profile/haiku', tools: ['browser'], prompt: 'p' },
          ctx,
        ),
      ).toEqual([]);
    });

    it('reports every rule with the given label', () => {
      expect(
        validateDynamicAgentDefinition(
          {
            basedOn: 'planner',
            model: 'm',
            tools: ['code_interpreter'],
            prompt: 'As of 2026-08-31.',
          },
          ctx,
        ),
      ).toEqual([
        'catalog_pricer.basedOn: "planner" is not a system worker (system workers: web_research)',
        'catalog_pricer.model: unknown model "m" (available: profile/haiku, profile/sonnet)',
        'catalog_pricer.tools: unknown tool(s) "code_interpreter" (tools available to dynamic agents: tavily_search, browser)',
        'catalog_pricer.prompt: contains a literal calendar date — phrase recency relative to "today" (e.g. "the last 3 months"); the run date is injected at execution time',
      ]);
    });

    it('rejects a reserved basedOn even when the system names list it', () => {
      expect(
        validateDynamicAgentDefinition(
          { basedOn: 'dynamic_agent', prompt: 'p' },
          { ...ctx, systemNames: ['dynamic_agent'] },
        ),
      ).toEqual([
        'catalog_pricer.basedOn: "dynamic_agent" is not a system worker (system workers: dynamic_agent)',
      ]);
    });

    it('skips the model check without a model catalog', () => {
      expect(
        validateDynamicAgentDefinition(
          { model: 'anything', prompt: 'p' },
          { label: 'x', systemNames: [], tools: [] },
        ),
      ).toEqual([]);
    });
  });

  describe('resolvePlanAgent', () => {
    const plan = parse({
      ...dynamicPlanInput,
      dynamicAgents: [
        ...dynamicPlanInput.dynamicAgents,
        { name: 'web_research', prompt: 'Inline shadow.' },
      ],
    });
    const system = ['web_research', 'report_generator'];

    it('prefers an inline definition over a system worker', () => {
      const resolved = resolvePlanAgent(plan, 'web_research', system, ['web_research']);
      expect(resolved.kind).toBe('dynamic');
      if (resolved.kind === 'dynamic') expect(resolved.def.prompt).toBe('Inline shadow.');
    });

    it('prefers a system worker over a promoted agent', () => {
      expect(resolvePlanAgent(parse(validPlan), 'web_research', system, ['web_research'])).toEqual({
        kind: 'system',
      });
    });

    it('resolves promoted names only when they are given', () => {
      expect(resolvePlanAgent(plan, 'catalog_pricer', system, ['catalog_pricer'])).toEqual({
        kind: 'promoted',
      });
      expect(resolvePlanAgent(plan, 'catalog_pricer', system)).toEqual({ kind: 'unknown' });
      expect(resolvePlanAgent(plan, 'ghost', new Set(system), [])).toEqual({ kind: 'unknown' });
    });
  });

  describe('composeDynamicSystemPrompt', () => {
    it('composes envelope, role, base, tools and specialisation', () => {
      expect(
        composeDynamicSystemPrompt({
          envelope: 'ENVELOPE',
          name: 'trend_scout',
          description: 'Finds trends.',
          base: { name: 'web_research', instructions: 'BASE' },
          tools: ['tavily_search', 'browser'],
          prompt: 'PROMPT',
        }),
      ).toBe(
        [
          'ENVELOPE',
          '## Your role: trend_scout\nFinds trends.',
          '## Base specialist instructions (web_research)\nBASE',
          '## Tools for this role\nFor this role, use only these tools: tavily_search, browser. If the task needs a tool outside this list, say so in your output instead of calling it.',
          '## Specialisation\nPROMPT',
        ].join('\n\n'),
      );
    });

    it('omits the description, base and tools sections when absent', () => {
      expect(
        composeDynamicSystemPrompt({ envelope: 'ENVELOPE', name: 'solo', prompt: 'PROMPT' }),
      ).toBe('ENVELOPE\n\n## Your role: solo\n\n## Instructions\nPROMPT');
    });

    it('states that a role with an empty tools list uses no tools', () => {
      expect(
        composeDynamicSystemPrompt({
          envelope: 'ENVELOPE',
          name: 'writer',
          tools: [],
          prompt: 'PROMPT',
        }),
      ).toBe(
        'ENVELOPE\n\n## Your role: writer\n\n## Tools for this role\nThis role uses no tools: work from the task inputs and your own knowledge.\n\n## Instructions\nPROMPT',
      );
    });
  });
});

describe('diffDynamicAgents (D-36)', () => {
  const agent = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    description: `${name} role`,
    tools: ['tavily_search', 'browser'],
    prompt: `Act as ${name}.`,
    ...extra,
  });
  it('returns no changes when the replan keeps every saved agent as saved', () => {
    const saved = { dynamicAgents: [agent('eu_analyst'), agent('scout')] };
    // Tool order is not a change.
    const generated = {
      dynamicAgents: [agent('scout'), agent('eu_analyst', { tools: ['browser', 'tavily_search'] })],
    };
    expect(diffDynamicAgents(saved, generated)).toEqual([]);
  });
  it('reports changed fields, dropped agents, then added agents', () => {
    const saved = {
      dynamicAgents: [agent('eu_analyst'), agent('scout'), agent('writer', { tools: undefined })],
    };
    const generated = {
      dynamicAgents: [
        agent('fresh_agent'),
        agent('eu_analyst', { prompt: 'Act differently.', model: 'opus' }),
        agent('writer', { tools: [] }),
      ],
    };
    expect(diffDynamicAgents(saved, generated)).toEqual([
      { name: 'eu_analyst', change: 'changed', fields: ['model', 'prompt'] },
      { name: 'scout', change: 'dropped' },
      { name: 'writer', change: 'changed', fields: ['tools'] },
      { name: 'fresh_agent', change: 'added' },
    ]);
  });
  it('treats plans without dynamicAgents as empty', () => {
    expect(diffDynamicAgents({}, {})).toEqual([]);
    expect(diffDynamicAgents({}, { dynamicAgents: [agent('a')] })).toEqual([
      { name: 'a', change: 'added' },
    ]);
  });
});
