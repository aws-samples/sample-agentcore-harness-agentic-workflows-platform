/** Shared deck fixtures for the renderer and GenerateDeck tests. */
import type { Deck } from '@agentic-platform/plan-schema';

export const FIXTURE_DECK: Deck = {
  title: 'Australian wine market brief',
  subtitle: 'Premiumisation, no/low and competitor moves',
  asOf: '2026-12-16',
  sourceReportVersion: 2,
  slides: [
    {
      layout: 'title',
      title: 'Australian wine market brief',
      subtitle: 'Premiumisation, no/low and competitor moves',
      sources: [],
      notes: 'Open with the decision we need.',
    },
    {
      layout: 'bullets',
      title: 'Premium red is growing while mainstream volume declines',
      message: 'Shift spend to the premium tier before the next quarter',
      bullets: ['Premium red value grew 12% year on year [2]', 'Mainstream volume fell 4% [3]'],
      sources: ['[2]', '[3]'],
      notes: 'Lead with the 12% figure.',
    },
    {
      layout: 'table',
      title: 'Three competitors moved on price this quarter',
      columns: ['Competitor', 'Move', 'Market'],
      rows: [
        ['Brand A', 'Cut RRP 10%', 'AU'],
        ['Brand B', 'Launched no/low line', 'UK'],
      ],
      sources: ['[4]'],
    },
    {
      layout: 'metrics',
      title: 'Premiumisation is the dominant signal',
      metrics: [
        { value: '12%', label: 'Premium red value growth', source: 'Report §2' },
        { value: '$4.5bn', label: 'Category value' },
      ],
      sources: [],
    },
    { layout: 'section', title: 'Recommendations', sources: [] },
    {
      layout: 'comparison',
      title: 'Risks cluster in grocery while gifting offers upside',
      left: { heading: 'Risks', bullets: ['Grocery price pressure'] },
      right: { heading: 'Opportunities', bullets: ['Direct-to-consumer gifting'] },
      sources: [],
    },
    {
      layout: 'bullets',
      title: 'Three actions for the next quarter',
      bullets: ['Reprice the premium range', 'Pilot a gifting bundle', 'Track no/low weekly'],
      sources: [],
    },
    {
      layout: 'sources',
      title: 'Sources',
      items: ['[2] Wine Australia export report', '[3] IWSR market data', '[4] Retail scan'],
      sources: [],
    },
  ],
};

/** An outline the deck_generator agent might return; parses to 8 slides. */
export const VALID_OUTLINE = [
  '=== slide: title',
  'title: Australian wine market brief',
  'subtitle: Premiumisation, no/low and competitor moves',
  '',
  '=== slide: bullets',
  'title: Premium red is growing while mainstream volume declines',
  '- Premium red value grew 12% year on year [2]',
  '- Mainstream volume fell 4% [3]',
  'sources: [2], [3]',
  '',
  '=== slide: table',
  'title: Three competitors moved on price this quarter',
  '| Competitor | Move |',
  '|---|---|',
  '| Brand A | Cut RRP 10% |',
  '',
  '=== slide: metrics',
  'title: Premiumisation is the dominant signal',
  '- 12% | Premium red value growth',
  '- $4.5bn | Category value',
  '',
  '=== slide: section',
  'title: Recommendations',
  '',
  '=== slide: comparison',
  'title: Risks cluster in grocery while gifting offers upside',
  'left: Risks',
  '- Grocery price pressure',
  'right: Opportunities',
  '- Direct-to-consumer gifting',
  '',
  '=== slide: bullets',
  'title: Three actions for the next quarter',
  '- Reprice the premium range',
  '',
  '=== slide: sources',
  'title: Sources',
  '- [2] Wine Australia export report',
].join('\n');

/** The report the outline above was built from. */
export const REPORT_MARKDOWN = [
  '# Australian wine market brief',
  'Premium red value grew 12% year on year [2]. Mainstream volume fell 4% [3].',
  'Category value is $4.5bn. Brand A cut RRP 10%.',
].join('\n');
