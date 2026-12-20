import { describe, expect, it } from 'vitest';
import {
  DECK_LIMITS,
  deckOutlineFormatSpec,
  parseDeckOutline,
  stripInlineMarkdown,
  stripLinks,
  stripWrappingFence,
  unmatchedFigures,
  type Deck,
} from '../src/deck';
import { artifactKeys, DeckRecordSchema, tableKeys } from '../src/records';

const meta = { asOf: '2026-12-16', reportVersion: 2 };

const titleSlide = [
  '=== slide: title',
  'title: Australian wine market brief',
  'subtitle: Premiumisation, no/low and competitor moves',
  'notes: Built from the latest report.',
].join('\n');

function bulletsSlide(n: number): string {
  return [
    '=== slide: bullets',
    `title: Finding ${n} changes how we price premium red`,
    'message: Shift spend to the premium tier',
    '- Premium red value grew 12% year on year [2]',
    '- Mainstream volume fell 4% over the same period [3]',
    'sources: [2], [3]',
    'notes: Lead with the 12% figure.',
  ].join('\n');
}

const tableSlide = [
  '=== slide: table',
  'title: Three competitors moved on price this quarter',
  '| Competitor | Move | Market |',
  '|---|---|---|',
  '| Brand A | Cut RRP 10% | AU |',
  '| Brand B | Launched no/low line | UK |',
].join('\n');

const metricsSlide = [
  '=== slide: metrics',
  'title: Premiumisation is the dominant signal',
  '- 12% | Premium red value growth | Report §2',
  '- $4.5bn | Category value',
].join('\n');

const comparisonSlide = [
  '=== slide: comparison',
  'title: Risks cluster in grocery while gifting offers upside',
  'left: Risks',
  '- Grocery price pressure',
  'right: Opportunities',
  '- Direct-to-consumer gifting',
].join('\n');

const sectionSlide = ['=== slide: section', 'title: Recommendations'].join('\n');

const sourcesSlide = [
  '=== slide: sources',
  'title: Sources',
  '- [2] Wine Australia export report, 2026',
  '- [3] IWSR market data',
].join('\n');

function outline(...slides: string[]): string {
  return slides.join('\n\n');
}

const validOutline = outline(
  titleSlide,
  bulletsSlide(1),
  tableSlide,
  metricsSlide,
  sectionSlide,
  comparisonSlide,
  bulletsSlide(2),
  sourcesSlide,
);

function expectOk(raw: string): Deck {
  const result = parseDeckOutline(raw, meta);
  if (!result.ok) {
    throw new Error(`expected ok, got issues: ${result.issues.join(' | ')}`);
  }
  return result.deck;
}

function expectIssues(raw: string): string[] {
  const result = parseDeckOutline(raw, meta);
  if (result.ok) {
    throw new Error('expected issues, got a deck');
  }
  return result.issues;
}

describe('parseDeckOutline', () => {
  it('parses every layout into the typed deck', () => {
    const deck = expectOk(validOutline);
    expect(deck.title).toBe('Australian wine market brief');
    expect(deck.subtitle).toBe('Premiumisation, no/low and competitor moves');
    expect(deck.asOf).toBe('2026-12-16');
    expect(deck.sourceReportVersion).toBe(2);
    expect(deck.slides.map((slide) => slide.layout)).toEqual([
      'title',
      'bullets',
      'table',
      'metrics',
      'section',
      'comparison',
      'bullets',
      'sources',
    ]);
    const bullets = deck.slides[1]!;
    expect(bullets).toMatchObject({
      layout: 'bullets',
      message: 'Shift spend to the premium tier',
      bullets: [
        'Premium red value grew 12% year on year [2]',
        'Mainstream volume fell 4% over the same period [3]',
      ],
      sources: ['[2]', '[3]'],
      notes: 'Lead with the 12% figure.',
    });
    expect(deck.slides[2]).toMatchObject({
      layout: 'table',
      columns: ['Competitor', 'Move', 'Market'],
      rows: [
        ['Brand A', 'Cut RRP 10%', 'AU'],
        ['Brand B', 'Launched no/low line', 'UK'],
      ],
    });
    expect(deck.slides[3]).toMatchObject({
      layout: 'metrics',
      metrics: [
        { value: '12%', label: 'Premium red value growth', source: 'Report §2' },
        { value: '$4.5bn', label: 'Category value' },
      ],
    });
    expect(deck.slides[5]).toMatchObject({
      layout: 'comparison',
      left: { heading: 'Risks', bullets: ['Grocery price pressure'] },
      right: { heading: 'Opportunities', bullets: ['Direct-to-consumer gifting'] },
    });
    expect(deck.slides[7]).toMatchObject({
      layout: 'sources',
      items: ['[2] Wine Australia export report, 2026', '[3] IWSR market data'],
    });
  });

  it('accepts an outline wrapped in a code fence and ignores a preamble', () => {
    const deck = expectOk(`Here is the deck:\n\`\`\`text\n${validOutline}\n\`\`\``);
    expect(deck.slides).toHaveLength(8);
  });

  it('joins multi-line notes and strips inline markdown but keeps citations', () => {
    const raw = validOutline.replace(
      '- Premium red value grew 12% year on year [2]',
      '- **Premium red** value grew `12%` year on year per [Wine Australia](https://example.com) [2]',
    ).replace('notes: Built from the latest report.', 'notes: First line.\nSecond line.');
    const deck = expectOk(raw);
    expect(deck.slides[0]!.notes).toBe('First line. Second line.');
    expect((deck.slides[1] as { bullets: string[] }).bullets[0]).toBe(
      'Premium red value grew 12% year on year per Wine Australia [2]',
    );
  });

  it('cuts over-long speaker notes instead of failing the deck', () => {
    const long = 'word '.repeat(DECK_LIMITS.notesChars);
    const deck = expectOk(validOutline.replace('notes: Built from the latest report.', `notes: ${long}`));
    const notes = deck.slides[0]!.notes!;
    expect(notes.length).toBe(DECK_LIMITS.notesChars);
    expect(notes.endsWith('…')).toBe(true);
  });

  it('reports a missing marker', () => {
    expect(expectIssues('# Deck\n- just some bullets')).toEqual([
      'no "=== slide: <layout>" marker lines found — start every slide with one',
    ]);
  });

  it('reports an unknown layout by slide number', () => {
    const issues = expectIssues(
      validOutline.replace('=== slide: metrics', '=== slide: chart'),
    );
    expect(issues).toEqual([
      'slide 4: unknown layout "chart" — use one of title, section, bullets, table, metrics, comparison, decision, ask, sources',
    ]);
  });

  it('requires the title slide first and only once', () => {
    const swapped = outline(
      bulletsSlide(1),
      titleSlide,
      tableSlide,
      metricsSlide,
      sectionSlide,
      comparisonSlide,
      bulletsSlide(2),
      sourcesSlide,
    );
    const issues = expectIssues(swapped);
    expect(issues).toContain('slide 1 (bullets) layout: the first slide must use layout "title"');
    expect(issues).toContain('slide 2 (title) layout: only the first slide may use layout "title"');
  });

  it('enforces the slide count', () => {
    const tooFew = outline(titleSlide, bulletsSlide(1), sourcesSlide);
    expect(expectIssues(tooFew)).toEqual([
      `deck: needs at least ${DECK_LIMITS.minSlides} slides`,
    ]);
    const tooMany = outline(
      titleSlide,
      ...Array.from({ length: DECK_LIMITS.maxSlides }, (_, i) => bulletsSlide(i)),
    );
    expect(expectIssues(tooMany)).toEqual([
      `deck: has more than ${DECK_LIMITS.maxSlides} slides — cut to ${DECK_LIMITS.maxSlides}`,
    ]);
  });

  it('enforces per-slide limits with slide-addressed issues', () => {
    const sevenBullets = bulletsSlide(1).replace(
      '- Mainstream volume fell 4% over the same period [3]',
      Array.from({ length: 6 }, (_, i) => `- extra point ${i}`).join('\n'),
    );
    const longTitle = bulletsSlide(2).replace(
      'title: Finding 2 changes how we price premium red',
      `title: ${'x'.repeat(DECK_LIMITS.titleChars + 1)}`,
    );
    const issues = expectIssues(
      outline(
        titleSlide,
        sevenBullets,
        tableSlide,
        metricsSlide,
        sectionSlide,
        comparisonSlide,
        longTitle,
        sourcesSlide,
      ),
    );
    expect(issues).toEqual([
      `slide 2 (bullets) bullets: has more than ${DECK_LIMITS.bullets} items — cut to ${DECK_LIMITS.bullets}`,
      `slide 7 (bullets) title: longer than ${DECK_LIMITS.titleChars} characters — shorten it`,
    ]);
  });

  it('checks table row width against the header', () => {
    const ragged = tableSlide.replace('| Brand A | Cut RRP 10% | AU |', '| Brand A | Cut RRP 10% |');
    const issues = expectIssues(
      outline(titleSlide, bulletsSlide(1), ragged, metricsSlide, sectionSlide, comparisonSlide, bulletsSlide(2), sourcesSlide),
    );
    expect(issues).toEqual([
      'slide 3 (table) rows: row 1 has 2 cells but the table has 3 columns',
    ]);
  });

  it('rejects a slide with no content for its layout', () => {
    const empty = ['=== slide: bullets', 'title: Something', 'Just prose, no bullets.'].join('\n');
    const issues = expectIssues(
      outline(titleSlide, empty, tableSlide, metricsSlide, sectionSlide, comparisonSlide, bulletsSlide(2), sourcesSlide),
    );
    expect(issues).toEqual([
      `slide 2 (bullets) bullets: needs at least 1 items`,
    ]);
  });

  it('requires a comparison to have both sides', () => {
    const oneSided = ['=== slide: comparison', 'title: Only risks', 'left: Risks', '- A'].join('\n');
    const issues = expectIssues(
      outline(titleSlide, bulletsSlide(1), tableSlide, metricsSlide, sectionSlide, oneSided, bulletsSlide(2), sourcesSlide),
    );
    expect(issues).toEqual([
      'slide 6 (comparison) right.heading: is missing or empty',
      'slide 6 (comparison) right.bullets: needs at least 1 items',
    ]);
  });
});

describe('decision and ask layouts', () => {
  const decisionSlide = [
    '=== slide: decision',
    'title: We should back Shiraz above A$35 this financial year',
    'decision: Shift 60% of promotional spend to the A$35+ tier from Q3',
    '- A$35+ Shiraz value grew 12% [2]',
    '- Mainstream volume fell 4% [3]',
    'sources: [2], [3]',
  ].join('\n');
  const askSlide = [
    '=== slide: ask',
    'title: We need three decisions from leadership this month',
    '- Approve the brand data pack | Brand Marketing | Within 2 weeks',
    '- Fund the retail price audit | Trade Marketing',
    '- Confirm the A$35+ target segment',
  ].join('\n');

  it('parses a decision with its evidence and asks with optional owner and timing', () => {
    const deck = expectOk(
      outline(titleSlide, bulletsSlide(1), metricsSlide, tableSlide, decisionSlide, askSlide, sourcesSlide),
    );
    expect(deck.slides[4]).toMatchObject({
      layout: 'decision',
      decision: 'Shift 60% of promotional spend to the A$35+ tier from Q3',
      evidence: ['A$35+ Shiraz value grew 12% [2]', 'Mainstream volume fell 4% [3]'],
      sources: ['[2]', '[3]'],
    });
    expect(deck.slides[5]).toMatchObject({
      layout: 'ask',
      asks: [
        { ask: 'Approve the brand data pack', owner: 'Brand Marketing', due: 'Within 2 weeks' },
        { ask: 'Fund the retail price audit', owner: 'Trade Marketing' },
        { ask: 'Confirm the A$35+ target segment' },
      ],
    });
  });

  it('requires the decision sentence and caps the evidence', () => {
    const noDecision = decisionSlide.replace(/^decision:.*$/m, '');
    const tooMuch = decisionSlide.replace(
      '- Mainstream volume fell 4% [3]',
      ['- Mainstream volume fell 4% [3]', '- c', '- d'].join('\n'),
    );
    expect(
      expectIssues(outline(titleSlide, bulletsSlide(1), metricsSlide, tableSlide, noDecision, askSlide, sourcesSlide)),
    ).toEqual(['slide 5 (decision) decision: is missing or empty']);
    expect(
      expectIssues(outline(titleSlide, bulletsSlide(1), metricsSlide, tableSlide, tooMuch, askSlide, sourcesSlide)),
    ).toEqual([
      `slide 5 (decision) evidence: has more than ${DECK_LIMITS.decisionEvidence} items — cut to ${DECK_LIMITS.decisionEvidence}`,
    ]);
  });

  it('checks decision and ask figures against the report', () => {
    const report = 'A$35+ Shiraz value grew 12% [2]. Mainstream volume fell 4%. Category value is $4.5bn. Brand A cut RRP 10%.';
    const deck = expectOk(
      outline(titleSlide, bulletsSlide(1), metricsSlide, tableSlide, decisionSlide, askSlide, sourcesSlide),
    );
    expect(unmatchedFigures(deck, report)).toEqual(['slide 5: "60%" does not appear in the report']);
  });
});

describe('stripInlineMarkdown', () => {
  it('removes emphasis, code and links but keeps citation markers', () => {
    expect(stripInlineMarkdown('**Bold** and *italic* and _under_ `code` [link](https://x.y) [2]')).toBe(
      'Bold and italic and under code link [2]',
    );
  });
  it('leaves arithmetic and snake_case alone', () => {
    expect(stripInlineMarkdown('2 * 3 = 6 for report_generator')).toBe('2 * 3 = 6 for report_generator');
  });
});

describe('linear-time parsing of untrusted model output (CodeQL js/polynomial-redos)', () => {
  const quick = (fn: () => unknown) => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  };

  it('strips links and images like the Markdown it replaces', () => {
    expect(stripLinks('see [Wine Australia](https://x.y/a) and ![logo](l.png) [2]')).toBe(
      'see Wine Australia and logo [2]',
    );
    expect(stripLinks('[2] and [3] stay; [](x) stays; ![](i.png) goes')).toBe(
      '[2] and [3] stay; [](x) stays;  goes',
    );
    expect(stripLinks('unclosed [link](https://x and [4]')).toBe('unclosed [link](https://x and [4]');
    expect(stripLinks('[a [b](u) c]')).toBe('[a b c]');
  });

  it('unwraps a fence only when it wraps the whole reply', () => {
    expect(stripWrappingFence('```text\n=== slide: title\n```')).toBe('=== slide: title');
    expect(stripWrappingFence('```\na\nb\n```')).toBe('a\nb');
    expect(stripWrappingFence('intro\n```\na\n```')).toBe('intro\n```\na\n```');
    expect(stripWrappingFence('```not a lang!\na\n```')).toBe('```not a lang!\na\n```');
  });

  it('handles the inputs CodeQL reported in milliseconds', () => {
    const n = 50_000;
    expect(quick(() => stripInlineMarkdown('![\\'.repeat(n)))).toBeLessThan(200);
    expect(quick(() => stripInlineMarkdown('![](' .repeat(n)))).toBeLessThan(200);
    expect(quick(() => stripInlineMarkdown('['.repeat(n) + ']'))).toBeLessThan(200);
    expect(quick(() => parseDeckOutline('```\n' + '\n '.repeat(n), meta))).toBeLessThan(500);
    expect(quick(() => parseDeckOutline('===slide:-' + ' '.repeat(n) + 'x', meta))).toBeLessThan(500);
  });

  it('still reads markers with spacing and a trailing ===', () => {
    const deck = expectOk(validOutline.replace('=== slide: table', '   ===slide :table ===  '));
    expect(deck.slides[2]!.layout).toBe('table');
  });
});

describe('unmatchedFigures', () => {
  const report = [
    '# Brief',
    'Premium red value grew 12% year on year [2]. Mainstream volume fell 4%.',
    'Category value is $4.5bn. Brand A cut RRP 10% in AU.',
  ].join('\n');

  it('returns nothing when every figure is in the report', () => {
    expect(unmatchedFigures(expectOk(validOutline), report)).toEqual([]);
  });

  it('flags a figure the report does not contain, once per slide', () => {
    const invented = validOutline.replace(
      '- Premium red value grew 12% year on year [2]',
      '- Premium red value grew 18% year on year, 18% ahead of plan [2]',
    );
    expect(unmatchedFigures(expectOk(invented), report)).toEqual([
      'slide 2: "18%" does not appear in the report',
    ]);
  });

  it('ignores citation markers, small integers and the sources slide', () => {
    const deck = expectOk(
      validOutline
        .replace('- Mainstream volume fell 4% over the same period [3]', '- Three priorities for 2 teams [14]')
        .replace('- [3] IWSR market data', '- [3] IWSR market data 2031'),
    );
    expect(unmatchedFigures(deck, report)).toEqual([]);
  });
});

describe('deckOutlineFormatSpec', () => {
  it('states the limits the parser enforces', () => {
    const spec = deckOutlineFormatSpec();
    expect(spec).toContain(`${DECK_LIMITS.minSlides}-${DECK_LIMITS.maxSlides} slides`);
    expect(spec).toContain('=== slide: <layout>');
    for (const layout of ['title', 'section', 'bullets', 'table', 'metrics', 'comparison', 'decision', 'ask', 'sources']) {
      expect(spec).toContain(`- ${layout}`);
    }
  });

  it('round-trips its own example', () => {
    const example = deckOutlineFormatSpec().split('Example:\n')[1]!;
    const deck = expectOk(
      outline(titleSlide, example, tableSlide, metricsSlide, sectionSlide, comparisonSlide, bulletsSlide(2), sourcesSlide),
    );
    expect(deck.slides[1]).toMatchObject({ layout: 'bullets', sources: ['[2]', '[3]'] });
  });
});

describe('deck keys and record', () => {
  it('keeps decks in the run partition, one per report version', () => {
    expect(tableKeys.deck('r1', 3)).toEqual({ pk: 'RUN#r1', sk: 'DECK#v000003' });
    expect(artifactKeys.deckPptx('wf', 'r1', 3)).toBe('artifacts/wf/r1/deck.v3.pptx');
    expect(artifactKeys.deckJson('wf', 'r1', 3)).toBe('artifacts/wf/r1/deck.v3.json');
  });

  it('parses a succeeded record', () => {
    const record = DeckRecordSchema.parse({
      runId: 'r1',
      version: 1,
      jobId: 'j1',
      status: 'succeeded',
      artifactKey: 'artifacts/wf/r1/deck.v1.pptx',
      slideCount: 10,
      warnings: [],
      attempts: 1,
      createdAt: '2026-12-16T00:00:00Z',
    });
    expect(record.status).toBe('succeeded');
  });
});
