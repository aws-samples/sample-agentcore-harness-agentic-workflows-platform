/**
 * Slide deck contract (D-39): the outline format the `deck_generator` agent
 * writes, its parser, the typed deck the renderer consumes, and the
 * faithfulness check that flags figures not found in the report.
 *
 * The agent writes a constrained text outline rather than JSON: D-31 found
 * model-written JSON-escaped prose malformed about a third of the time. Each
 * slide starts with an explicit `=== slide: <layout>` marker (Marp-style
 * `---` separators collide with Markdown tables and horizontal rules). Code
 * owns layout and rendering; the model never chooses coordinates.
 */
import { z } from 'zod';

/**
 * Content bounds, sized for a business audience: few slides, few words per
 * slide, detail in the speaker notes. The prompt and the parser's issue
 * messages read these, so an over-long slide goes back to the agent to cut.
 */
export const DECK_LIMITS = {
  minSlides: 6,
  maxSlides: 12,
  titleChars: 90,
  subtitleChars: 120,
  messageChars: 110,
  sectionTitleChars: 60,
  bullets: 4,
  bulletChars: 100,
  tableColumns: 4,
  tableRows: 5,
  columnHeaderChars: 24,
  cellChars: 60,
  minMetrics: 2,
  maxMetrics: 4,
  metricValueChars: 12,
  metricLabelChars: 50,
  comparisonBullets: 3,
  comparisonBulletChars: 90,
  comparisonHeadingChars: 30,
  decisionChars: 140,
  decisionEvidence: 3,
  evidenceChars: 100,
  asks: 4,
  askChars: 80,
  askOwnerChars: 30,
  askDueChars: 30,
  sourceItems: 8,
  sourceItemChars: 160,
  slideSources: 6,
  slideSourceChars: 80,
  notesChars: 800,
} as const;

export const DECK_LAYOUTS = [
  'title',
  'section',
  'bullets',
  'table',
  'metrics',
  'comparison',
  'decision',
  'ask',
  'sources',
] as const;
export type DeckLayout = (typeof DECK_LAYOUTS)[number];

const text = (max: number) => z.string().trim().min(1).max(max);

const common = {
  notes: z.string().max(DECK_LIMITS.notesChars).optional(),
  sources: z
    .array(text(DECK_LIMITS.slideSourceChars))
    .max(DECK_LIMITS.slideSources)
    .default([]),
};

const comparisonSide = z.object({
  heading: text(DECK_LIMITS.comparisonHeadingChars),
  bullets: z
    .array(text(DECK_LIMITS.comparisonBulletChars))
    .min(1)
    .max(DECK_LIMITS.comparisonBullets),
});

export const DeckSlideSchema = z.discriminatedUnion('layout', [
  z.object({
    layout: z.literal('title'),
    title: text(DECK_LIMITS.titleChars),
    subtitle: text(DECK_LIMITS.subtitleChars).optional(),
    ...common,
  }),
  z.object({
    layout: z.literal('section'),
    title: text(DECK_LIMITS.sectionTitleChars),
    ...common,
  }),
  z.object({
    layout: z.literal('bullets'),
    title: text(DECK_LIMITS.titleChars),
    message: text(DECK_LIMITS.messageChars).optional(),
    bullets: z.array(text(DECK_LIMITS.bulletChars)).min(1).max(DECK_LIMITS.bullets),
    ...common,
  }),
  z.object({
    layout: z.literal('table'),
    title: text(DECK_LIMITS.titleChars),
    message: text(DECK_LIMITS.messageChars).optional(),
    columns: z
      .array(text(DECK_LIMITS.columnHeaderChars))
      .min(2)
      .max(DECK_LIMITS.tableColumns),
    rows: z
      .array(z.array(z.string().max(DECK_LIMITS.cellChars)))
      .min(1)
      .max(DECK_LIMITS.tableRows),
    ...common,
  }),
  z.object({
    layout: z.literal('metrics'),
    title: text(DECK_LIMITS.titleChars),
    metrics: z
      .array(
        z.object({
          value: text(DECK_LIMITS.metricValueChars),
          label: text(DECK_LIMITS.metricLabelChars),
          source: text(DECK_LIMITS.metricLabelChars).optional(),
        }),
      )
      .min(DECK_LIMITS.minMetrics)
      .max(DECK_LIMITS.maxMetrics),
    ...common,
  }),
  z.object({
    layout: z.literal('comparison'),
    title: text(DECK_LIMITS.titleChars),
    left: comparisonSide,
    right: comparisonSide,
    ...common,
  }),
  z.object({
    layout: z.literal('decision'),
    title: text(DECK_LIMITS.titleChars),
    /** The recommended decision, one sentence. */
    decision: text(DECK_LIMITS.decisionChars),
    /** The evidence behind it, with figures. */
    evidence: z.array(text(DECK_LIMITS.evidenceChars)).min(1).max(DECK_LIMITS.decisionEvidence),
    ...common,
  }),
  z.object({
    layout: z.literal('ask'),
    title: text(DECK_LIMITS.titleChars),
    asks: z
      .array(
        z.object({
          ask: text(DECK_LIMITS.askChars),
          owner: text(DECK_LIMITS.askOwnerChars).optional(),
          due: text(DECK_LIMITS.askDueChars).optional(),
        }),
      )
      .min(1)
      .max(DECK_LIMITS.asks),
    ...common,
  }),
  z.object({
    layout: z.literal('sources'),
    title: text(DECK_LIMITS.sectionTitleChars),
    items: z
      .array(text(DECK_LIMITS.sourceItemChars))
      .min(1)
      .max(DECK_LIMITS.sourceItems),
    ...common,
  }),
]);
export type DeckSlide = z.infer<typeof DeckSlideSchema>;

export const DeckSchema = z
  .object({
    title: text(DECK_LIMITS.titleChars),
    subtitle: z.string().max(DECK_LIMITS.subtitleChars).optional(),
    /** ISO date (YYYY-MM-DD) the deck was generated. */
    asOf: z.string().min(1),
    /** Report version the deck was built from. */
    sourceReportVersion: z.number().int().min(1),
    slides: z
      .array(DeckSlideSchema)
      .min(DECK_LIMITS.minSlides)
      .max(DECK_LIMITS.maxSlides),
  })
  .superRefine((deck, ctx) => {
    if (deck.slides[0] && deck.slides[0].layout !== 'title') {
      ctx.addIssue({
        code: 'custom',
        path: ['slides', 0, 'layout'],
        message: 'the first slide must use layout "title"',
      });
    }
    deck.slides.forEach((slide, index) => {
      if (index > 0 && slide.layout === 'title') {
        ctx.addIssue({
          code: 'custom',
          path: ['slides', index, 'layout'],
          message: 'only the first slide may use layout "title"',
        });
      }
      if (slide.layout === 'table') {
        slide.rows.forEach((row, rowIndex) => {
          if (row.length !== slide.columns.length) {
            ctx.addIssue({
              code: 'custom',
              path: ['slides', index, 'rows', rowIndex],
              message: `row ${rowIndex + 1} has ${row.length} cells but the table has ${slide.columns.length} columns`,
            });
          }
        });
      }
    });
  });
export type Deck = z.infer<typeof DeckSchema>;

// ── Outline format (sent to the agent in every request) ────────────────────

/**
 * The outline grammar, as the agent is told it. Platform-owned: it travels in
 * the user message, so an admin prompt override in Settings cannot break the
 * parser (a per-invocation systemPrompt REPLACES the harness prompt).
 */
export function deckOutlineFormatSpec(): string {
  const L = DECK_LIMITS;
  return [
    `Write the deck as a plain-text outline. Start every slide with a marker line "=== slide: <layout>". Under it, write one field per line as "key: value", bullets as "- text", and table rows as "| a | b |".`,
    `Layouts and their fields:`,
    `- title (first slide only, exactly once): title, subtitle (optional).`,
    `- section: title (at most ${L.sectionTitleChars} characters). A divider before a group of slides.`,
    `- bullets: title, message (optional one-line takeaway), then 1-${L.bullets} "- " bullets of at most ${L.bulletChars} characters.`,
    `- table: title, message (optional), then a Markdown table: a header row of 2-${L.tableColumns} columns, the "|---|" separator row, then 1-${L.tableRows} rows with the same number of cells.`,
    `- metrics: title, then ${L.minMetrics}-${L.maxMetrics} bullets "- <value> | <label> | <source>" (value at most ${L.metricValueChars} characters, e.g. "12%" or "$4.5bn"; source optional).`,
    `- comparison: title, then "left: <heading>" followed by 1-${L.comparisonBullets} bullets, then "right: <heading>" followed by 1-${L.comparisonBullets} bullets.`,
    `- decision: title, then "decision: <the recommended decision in one sentence, at most ${L.decisionChars} characters>", then 1-${L.decisionEvidence} "- " evidence bullets of at most ${L.evidenceChars} characters, each with its figure.`,
    `- ask: title, then 1-${L.asks} bullets "- <what we need, at most ${L.askChars} characters> | <owner> | <by when>" (owner and timing optional).`,
    `- sources: title, then 1-${L.sourceItems} "- " bullets, one reference each, at most ${L.sourceItemChars} characters.`,
    `Every slide may also have "sources: [1], [3]" (the report's citation markers it relies on) and a final "notes: ..." line with speaker notes of 1-3 sentences (at most ${L.notesChars} characters); notes run to the end of the slide.`,
    `Rules: ${L.minSlides}-${L.maxSlides} slides in total. Titles at most ${L.titleChars} characters. Table cells at most ${L.cellChars} characters. Plain text only: no Markdown bold, italics, links, images, or code fences.`,
    `Keep slides sparse: short phrases, not sentences of detail. Put supporting detail in the speaker notes.`,
    `Example:`,
    `=== slide: bullets`,
    `title: Premium red is growing while mainstream volume declines`,
    `message: Shift spend to the premium tier before the next quarter`,
    `- Premium red value grew 12% year on year [2]`,
    `- Mainstream volume fell 4% over the same period [3]`,
    `sources: [2], [3]`,
    `notes: Lead with the 12% figure; the decline is the context.`,
  ].join('\n');
}

// ── Parser ─────────────────────────────────────────────────────────────────

export type ParseDeckResult =
  | { ok: true; deck: Deck }
  | { ok: false; issues: string[] };

// Matched against a trimmed line. No two adjacent parts can match the same
// characters, so matching is linear (CodeQL js/polynomial-redos).
const MARKER = /^===\s*slide\s*:\s*([A-Za-z-]+)(?:\s*===)?$/;
const FIELD = /^\s*(title|subtitle|message|decision|sources|notes|left|right)\s*:\s*(.*)$/i;
const BULLET = /^\s*[-*•]\s+(.*)$/;
const TABLE_ROW = /^\s*\|(.*)\|\s*$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/**
 * Replace Markdown links and images with their text in one linear pass:
 * "[text](url)" → "text", "![alt](url)" → "alt". Anything else, including
 * citation markers such as "[2]", is kept. A scanner rather than a regex:
 * the regex form backtracks polynomially on crafted model output.
 */
export function stripLinks(value: string): string {
  let out = '';
  let i = 0;
  // Index of the first "]" / ")" at or after the scan position, cached so
  // runs of "[" never rescan the same span.
  let close = -2;
  let paren = -2;
  while (i < value.length) {
    const open = value.indexOf('[', i);
    if (open === -1) {
      break;
    }
    if (close < open) {
      close = value.indexOf(']', open + 1);
    }
    if (close === -1) {
      break; // no "]" left, so no link can start after this point
    }
    const isImage = open > 0 && value[open - 1] === '!';
    const text = value.slice(open + 1, close);
    if (value[close + 1] === '(' && !text.includes('[') && (text.length > 0 || isImage)) {
      if (paren < close + 2) {
        paren = value.indexOf(')', close + 2);
      }
      if (paren === -1) {
        break; // no ")" left, so no later link can close either
      }
      out += value.slice(i, isImage ? open - 1 : open) + text;
      i = paren + 1;
      continue;
    }
    out += value.slice(i, open + 1);
    i = open + 1;
  }
  return out + value.slice(i);
}

/** Remove inline Markdown emphasis, code and links; keep citation markers. */
export function stripInlineMarkdown(value: string): string {
  return stripLinks(value)
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1$2')
    .replace(/(^|[^\w_])_(?!\s)([^_]+?)_(?!\w)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Unwrap one ```lang … ``` fence around the whole reply (string ops, no regex). */
export function stripWrappingFence(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```') || trimmed.length < 6) {
    return trimmed;
  }
  const firstNewline = trimmed.indexOf('\n');
  if (firstNewline === -1) {
    return trimmed;
  }
  // The opening line may name a language ("```text"), nothing else.
  if (!/^[A-Za-z]*$/.test(trimmed.slice(3, firstNewline).trim())) {
    return trimmed;
  }
  return trimmed.slice(firstNewline + 1, trimmed.length - 3).replace(/\n$/, '');
}

function splitCells(row: string): string[] {
  return row.split('|').map((cell) => stripInlineMarkdown(cell));
}

function splitSources(value: string): string[] {
  return value
    .split(/,|;/)
    .map((item) => stripInlineMarkdown(item))
    .filter((item) => item.length > 0);
}

interface RawBlock {
  layout: string;
  /** 1-based slide number, for issue messages. */
  number: number;
  lines: string[];
}

/**
 * Parse the agent's outline into a validated deck. Issues name the slide
 * number and layout so a repair turn can quote them back to the agent.
 */
export function parseDeckOutline(
  raw: string,
  meta: { asOf: string; reportVersion: number },
): ParseDeckResult {
  const lines = stripWrappingFence(raw).split(/\r?\n/);
  const blocks: RawBlock[] = [];
  for (const line of lines) {
    const marker = MARKER.exec(line.trim());
    if (marker) {
      blocks.push({
        layout: marker[1]!.toLowerCase(),
        number: blocks.length + 1,
        lines: [],
      });
    } else if (blocks.length > 0) {
      blocks[blocks.length - 1]!.lines.push(line);
    }
  }
  if (blocks.length === 0) {
    return {
      ok: false,
      issues: ['no "=== slide: <layout>" marker lines found — start every slide with one'],
    };
  }

  const issues: string[] = [];
  const slides: unknown[] = [];
  for (const block of blocks) {
    if (!(DECK_LAYOUTS as readonly string[]).includes(block.layout)) {
      issues.push(
        `slide ${block.number}: unknown layout "${block.layout}" — use one of ${DECK_LAYOUTS.join(', ')}`,
      );
      continue;
    }
    slides.push(parseBlock(block));
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const first = slides[0] as { layout?: string; title?: string; subtitle?: string };
  const candidate = {
    title: first.layout === 'title' && first.title ? first.title : '',
    ...(first.layout === 'title' && first.subtitle ? { subtitle: first.subtitle } : {}),
    asOf: meta.asOf,
    sourceReportVersion: meta.reportVersion,
    slides,
  };
  const parsed = DeckSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, issues: formatDeckIssues(parsed.error, blocks) };
  }
  return { ok: true, deck: parsed.data };
}

function parseBlock(block: RawBlock): Record<string, unknown> {
  const fields: Record<string, string> = {};
  const bullets: string[] = [];
  const tableRows: string[][] = [];
  const left: string[] = [];
  const right: string[] = [];
  let leftHeading: string | undefined;
  let rightHeading: string | undefined;
  let side: 'left' | 'right' | undefined;
  let notes: string[] | undefined;

  for (const line of block.lines) {
    if (notes) {
      // Notes run to the end of the slide; continuation lines are joined.
      if (line.trim().length > 0) {
        notes.push(line.trim());
      }
      continue;
    }
    if (line.trim().length === 0) {
      continue;
    }
    const field = FIELD.exec(line);
    if (field) {
      const key = field[1]!.toLowerCase();
      const value = field[2] ?? '';
      if (key === 'notes') {
        notes = value.trim().length > 0 ? [value.trim()] : [];
      } else if (key === 'left') {
        side = 'left';
        leftHeading = stripInlineMarkdown(value);
      } else if (key === 'right') {
        side = 'right';
        rightHeading = stripInlineMarkdown(value);
      } else {
        fields[key] = value;
      }
      continue;
    }
    if (TABLE_ROW.test(line) || TABLE_SEPARATOR.test(line)) {
      if (TABLE_SEPARATOR.test(line)) {
        continue;
      }
      tableRows.push(splitCells(TABLE_ROW.exec(line)![1]!));
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      const item = bullet[1]!;
      if (block.layout === 'comparison' && side) {
        (side === 'left' ? left : right).push(stripInlineMarkdown(item));
      } else if (block.layout === 'metrics' || block.layout === 'ask') {
        bullets.push(item);
      } else {
        bullets.push(stripInlineMarkdown(item));
      }
    }
    // Any other stray prose line is ignored: the schema still requires the
    // layout's content, so a slide made only of prose fails validation.
  }

  const clean = (key: string) =>
    fields[key] !== undefined ? stripInlineMarkdown(fields[key]!) : undefined;
  const optional = (key: string) => {
    const value = clean(key);
    return value ? { [key]: value } : {};
  };
  // Notes never overflow a slide, so an over-long note is cut, not failed.
  const joinedNotes = notes && notes.length > 0 ? notes.join(' ') : undefined;
  const notesText =
    joinedNotes && joinedNotes.length > DECK_LIMITS.notesChars
      ? `${joinedNotes.slice(0, DECK_LIMITS.notesChars - 1).trimEnd()}…`
      : joinedNotes;
  const commonFields = {
    ...(notesText ? { notes: notesText } : {}),
    sources: fields.sources ? splitSources(fields.sources) : [],
  };

  switch (block.layout) {
    case 'title':
      return { layout: 'title', title: clean('title') ?? '', ...optional('subtitle'), ...commonFields };
    case 'section':
      return { layout: 'section', title: clean('title') ?? '', ...commonFields };
    case 'bullets':
      return {
        layout: 'bullets',
        title: clean('title') ?? '',
        ...optional('message'),
        bullets,
        ...commonFields,
      };
    case 'table': {
      const [header, ...rows] = tableRows;
      return {
        layout: 'table',
        title: clean('title') ?? '',
        ...optional('message'),
        columns: header ?? [],
        rows,
        ...commonFields,
      };
    }
    case 'metrics':
      return {
        layout: 'metrics',
        title: clean('title') ?? '',
        metrics: bullets.map((item) => {
          const [value, label, source] = item.split('|').map((part) => stripInlineMarkdown(part));
          return {
            value: value ?? '',
            label: label ?? '',
            ...(source ? { source } : {}),
          };
        }),
        ...commonFields,
      };
    case 'decision':
      return {
        layout: 'decision',
        title: clean('title') ?? '',
        decision: clean('decision') ?? '',
        evidence: bullets,
        ...commonFields,
      };
    case 'ask':
      return {
        layout: 'ask',
        title: clean('title') ?? '',
        asks: bullets.map((item) => {
          const [ask, owner, due] = item.split('|').map((part) => stripInlineMarkdown(part));
          return {
            ask: ask ?? '',
            ...(owner ? { owner } : {}),
            ...(due ? { due } : {}),
          };
        }),
        ...commonFields,
      };
    case 'comparison':
      return {
        layout: 'comparison',
        title: clean('title') ?? '',
        left: { heading: leftHeading ?? '', bullets: left },
        right: { heading: rightHeading ?? '', bullets: right },
        ...commonFields,
      };
    default:
      return {
        layout: 'sources',
        title: clean('title') ?? 'Sources',
        items: bullets,
        ...commonFields,
      };
  }
}

/** Turn zod issues into slide-addressed messages the agent can act on. */
function formatDeckIssues(error: z.ZodError, blocks: RawBlock[]): string[] {
  const messages = error.issues.map((issue) => {
    const path = issue.path;
    if (path[0] === 'slides' && typeof path[1] === 'number') {
      const block = blocks[path[1]];
      const where = `slide ${path[1] + 1}${block ? ` (${block.layout})` : ''}`;
      const field = path.slice(2).filter((part) => typeof part === 'string').join('.');
      return `${where}${field ? ` ${field}` : ''}: ${describeIssue(issue)}`;
    }
    if (path[0] === 'slides') {
      return `deck: ${describeIssue(issue, 'slides')}`;
    }
    if (path[0] === 'title') {
      return 'slide 1 (title): title is required';
    }
    return `deck${path.length > 0 ? ` ${path.join('.')}` : ''}: ${describeIssue(issue)}`;
  });
  return [...new Set(messages)];
}

function describeIssue(issue: z.core.$ZodIssue, noun = 'items'): string {
  if (issue.code === 'too_big') {
    const max = Number(issue.maximum);
    return issue.origin === 'string'
      ? `longer than ${max} characters — shorten it`
      : `has more than ${max} ${noun} — cut to ${max}`;
  }
  if (issue.code === 'too_small') {
    const min = Number(issue.minimum);
    return issue.origin === 'string'
      ? 'is missing or empty'
      : `needs at least ${min} ${noun}`;
  }
  if (issue.code === 'invalid_type') {
    return 'is missing';
  }
  return issue.message;
}

// ── Faithfulness check ─────────────────────────────────────────────────────

const FIGURE = /(?:[$€£]\s?)?\d[\d,]*(?:\.\d+)?\s?(?:%|bn|m\b|k\b|x\b)?/gi;
const MAX_WARNINGS = 20;

function normalizeFigure(value: string): string {
  return value.toLowerCase().replace(/[\s,]/g, '');
}

/** Numeric core of a figure: "$4.5bn" → "4.5", "1,200" → "1200". */
function figureCore(value: string): string {
  return normalizeFigure(value).replace(/[^0-9.]/g, '').replace(/\.$/, '');
}

function slideStrings(slide: DeckSlide): string[] {
  const out: string[] = [slide.title];
  switch (slide.layout) {
    case 'title':
      if (slide.subtitle) out.push(slide.subtitle);
      break;
    case 'bullets':
      if (slide.message) out.push(slide.message);
      out.push(...slide.bullets);
      break;
    case 'table':
      if (slide.message) out.push(slide.message);
      out.push(...slide.columns, ...slide.rows.flat());
      break;
    case 'metrics':
      for (const metric of slide.metrics) out.push(metric.value, metric.label);
      break;
    case 'comparison':
      out.push(slide.left.heading, ...slide.left.bullets, slide.right.heading, ...slide.right.bullets);
      break;
    case 'decision':
      out.push(slide.decision, ...slide.evidence);
      break;
    case 'ask':
      for (const ask of slide.asks) out.push(ask.ask);
      break;
    default:
      break;
  }
  return out;
}

/**
 * Figures on the slides that appear nowhere in the report. A warning, never
 * a blocker: it catches invented numbers, not misused ones. Ignores citation
 * markers ([2]), integers below 10 (list counts), and the sources slide.
 */
export function unmatchedFigures(deck: Deck, reportMarkdown: string): string[] {
  const report = normalizeFigure(reportMarkdown);
  const reportCores = new Set(
    (reportMarkdown.match(FIGURE) ?? []).map(figureCore).filter((core) => core.length > 0),
  );
  const warnings: string[] = [];
  const seen = new Set<string>();
  deck.slides.forEach((slide, index) => {
    if (slide.layout === 'sources') {
      return;
    }
    for (const value of slideStrings(slide)) {
      const withoutCitations = value.replace(/\[\d+(?:\s*[,–-]\s*\d+)*\]/g, ' ');
      for (const match of withoutCitations.match(FIGURE) ?? []) {
        const token = match.trim();
        const core = figureCore(token);
        if (core.length === 0) continue;
        if (!core.includes('.') && Number(core) < 10) continue;
        if (report.includes(normalizeFigure(token)) || reportCores.has(core)) continue;
        const key = `${index}:${core}`;
        if (seen.has(key)) continue;
        seen.add(key);
        warnings.push(`slide ${index + 1}: "${token}" does not appear in the report`);
        if (warnings.length >= MAX_WARNINGS) return;
      }
    }
  });
  return warnings.slice(0, MAX_WARNINGS);
}

// ── Theme ──────────────────────────────────────────────────────────────────

const hexColor = z
  .string()
  .regex(/^[0-9A-Fa-f]{6}$/, 'must be a 6-digit hex colour without "#", e.g. "1F3A5F"');

/** Largest logo data URI accepted (about 70 KB of image). */
export const DECK_LOGO_MAX_CHARS = 100_000;

/**
 * A workload's deck branding (D-39). Every field is optional; anything left
 * out keeps the platform default. Type sizes are not themeable: they are
 * tied to DECK_LIMITS, which keep text inside each layout.
 */
export const DeckThemeSchema = z
  .object({
    /** Use a font installed where the deck is opened (Calibri, Arial, …). */
    fontFace: z.string().trim().min(1).max(64).optional(),
    colors: z
      .object({
        /** Titles, title-slide background, table headers. */
        primary: hexColor,
        /** Key messages, headline figures, accent bars. */
        accent: hexColor,
        /** Body text. */
        text: hexColor,
        /** Sources, page numbers, owner and timing lines. */
        muted: hexColor,
        /** Card and table-stripe backgrounds. */
        light: hexColor,
        /** Text on the title slide. */
        white: hexColor,
        /** Footer rule and table borders. */
        rule: hexColor,
      })
      .partial()
      .strict()
      .optional(),
    /** Shown top right on the title slide. */
    logo: z
      .object({
        /** pptxgenjs data URI: "image/png;base64,…" or "image/jpeg;base64,…". */
        data: z
          .string()
          .max(DECK_LOGO_MAX_CHARS, 'logo is too large — use an image under about 70 KB')
          .regex(/^image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/, 'must be a PNG or JPEG data URI'),
        /** Width in inches (the slide is 13.33 × 7.5 in). */
        width: z.number().positive().max(4),
        /** Height in inches. */
        height: z.number().positive().max(2),
      })
      .strict()
      .optional(),
  })
  .strict();
export type DeckTheme = z.infer<typeof DeckThemeSchema>;
