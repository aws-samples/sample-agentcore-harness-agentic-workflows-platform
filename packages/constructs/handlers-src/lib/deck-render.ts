/**
 * Deck renderer (D-39): a validated Deck → an editable .pptx via pptxgenjs.
 *
 * Code owns every coordinate; the model only wrote content. Canvas is
 * LAYOUT_WIDE (13.333 × 7.5 in). One render function per layout, one theme
 * object, a footer with sources and page number on every slide but the
 * title, and speaker notes from `notes`.
 *
 * pptxgenjs 4.x rules followed here (verified upstream behaviors):
 * - set `layout` before the first addSlide;
 * - build a fresh options object per add* call (option objects are mutated);
 * - native bullets via `bullet: true` (a literal "•" renders doubled);
 * - `margin: 0` on text that must align with shapes;
 * - hex colors without '#' or alpha;
 * - no shrink-to-fit: the DECK_LIMITS content bounds keep text in its box;
 * - no images from file paths (the only image is an optional data-URI logo).
 */
import PptxGenJS from 'pptxgenjs';
import type { Deck, DeckSlide, DeckTheme } from '@agentic-platform/plan-schema';

export const PPTX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/**
 * Platform default look. Workloads rebrand with a theme file (fonts, colours,
 * logo) instead of editing this: see docs/slide-decks.md. Type sizes are
 * deliberately not themeable; they are tied to DECK_LIMITS.
 */
export const DEFAULT_DECK_THEME = {
  /** Calibri has a metric-compatible substitute (Carlito), so layout holds in Keynote/LibreOffice. */
  fontFace: 'Calibri',
  colors: {
    primary: '1F3A5F',
    accent: '2E86AB',
    text: '1F2933',
    muted: '5C6B73',
    light: 'F2F4F7',
    white: 'FFFFFF',
    rule: 'D9DEE3',
  },
  size: {
    title: 28,
    titleSlide: 40,
    titleSlideSubtitle: 20,
    section: 36,
    message: 20,
    body: 20,
    bodySparse: 24,
    comparisonHeading: 20,
    comparisonBody: 16,
    table: 16,
    tableDense: 14,
    metricValue: 40,
    metricLabel: 16,
    sources: 12,
    footer: 10,
    label: 12,
    decision: 26,
    evidence: 20,
    ask: 20,
    askMeta: 14,
  },
  /** Optional logo: a 'image/png;base64,…' data URI and its size in inches. */
  logo: undefined as { data: string; w: number; h: number } | undefined,
};

export type ResolvedDeckTheme = typeof DEFAULT_DECK_THEME;

/** Overlay a workload theme on the defaults; absent fields keep the default. */
export function resolveDeckTheme(override?: DeckTheme): ResolvedDeckTheme {
  return {
    ...DEFAULT_DECK_THEME,
    fontFace: override?.fontFace ?? DEFAULT_DECK_THEME.fontFace,
    colors: { ...DEFAULT_DECK_THEME.colors, ...(override?.colors ?? {}) },
    logo: override?.logo
      ? { data: override.logo.data, w: override.logo.width, h: override.logo.height }
      : undefined,
  };
}

/**
 * The theme of the deck being drawn. Set once per renderDeck call. Safe as a
 * module variable because every add* call runs synchronously before the
 * only await (pptx.write), so two renders can never interleave their drawing.
 */
let theme: ResolvedDeckTheme = DEFAULT_DECK_THEME;

const SLIDE_W = 13.333;
const SLIDE_H = 7.5;
const MARGIN = 0.6;
const CONTENT_W = SLIDE_W - 2 * MARGIN;
const BOX = {
  title: { y: 0.45, h: 1.0 },
  message: { y: 1.45, h: 0.6 },
  body: { y: 2.2, h: 4.4 },
  /** Body when a slide has no message line. */
  bodyTall: { y: 1.6, h: 5.0 },
  rule: { y: 6.85 },
  footer: { y: 6.9, h: 0.35 },
} as const;

type Slide = PptxGenJS.Slide;
type SlideOf<L extends DeckSlide['layout']> = Extract<DeckSlide, { layout: L }>;

interface RenderContext {
  pptx: PptxGenJS;
  deck: Deck;
}

/** Render a deck to .pptx bytes, in the platform default look or a theme. */
export async function renderDeck(deck: Deck, themeOverride?: DeckTheme): Promise<Buffer> {
  theme = resolveDeckTheme(themeOverride);
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE'; // must precede the first addSlide
  pptx.title = deck.title;
  pptx.subject = `Built from report version ${deck.sourceReportVersion}`;
  pptx.author = 'Agentic platform';
  const context: RenderContext = { pptx, deck };
  const total = deck.slides.length;
  deck.slides.forEach((slide, index) => {
    const s = pptx.addSlide();
    renderSlide(context, s, slide);
    if (slide.layout !== 'title') {
      footer(s, slide.sources, index + 1, total);
    }
    if (slide.notes) {
      s.addNotes(slide.notes);
    }
  });
  const out = await pptx.write({ outputType: 'nodebuffer' });
  return Buffer.isBuffer(out) ? out : Buffer.from(out as Uint8Array);
}

function renderSlide(context: RenderContext, s: Slide, slide: DeckSlide): void {
  switch (slide.layout) {
    case 'title':
      return renderTitle(context, s, slide);
    case 'section':
      return renderSection(context, s, slide);
    case 'bullets':
      return renderBullets(s, slide);
    case 'table':
      return renderTable(s, slide);
    case 'metrics':
      return renderMetrics(context, s, slide);
    case 'comparison':
      return renderComparison(s, slide);
    case 'decision':
      return renderDecision(s, slide);
    case 'ask':
      return renderAsk(s, slide);
    case 'sources':
      return renderSources(s, slide);
  }
}

// ── Shared pieces ──────────────────────────────────────────────────────────

function base(extra: Record<string, unknown> = {}): PptxGenJS.TextPropsOptions {
  return {
    fontFace: theme.fontFace,
    color: theme.colors.text,
    margin: 0,
    valign: 'top',
    align: 'left',
    ...extra,
  };
}

function slideTitle(s: Slide, title: string): void {
  s.addText(
    title,
    base({
      x: MARGIN,
      y: BOX.title.y,
      w: CONTENT_W,
      h: BOX.title.h,
      fontSize: theme.size.title,
      bold: true,
      color: theme.colors.primary,
      valign: 'bottom',
    }),
  );
}

function slideMessage(s: Slide, message: string | undefined): void {
  if (!message) {
    return;
  }
  s.addText(
    message,
    base({
      x: MARGIN,
      y: BOX.message.y,
      w: CONTENT_W,
      h: BOX.message.h,
      fontSize: theme.size.message,
      color: theme.colors.accent,
      valign: 'middle',
    }),
  );
}

function bodyBox(hasMessage: boolean): { y: number; h: number } {
  return hasMessage ? BOX.body : BOX.bodyTall;
}

/**
 * Native bullets, ONE run per paragraph. pptxgenjs writes an <a:pPr> for
 * every run, so a paragraph mixing bold and plain runs gets two pPr
 * elements, which is invalid OOXML and risks PowerPoint's repair prompt
 * (D-39). Keep styling at the paragraph level.
 */
function bulletParagraphs(items: string[], fontSize: number): PptxGenJS.TextProps[] {
  const paraSpaceAfter = Math.round(fontSize * 0.6);
  return items.map((item) => ({
    text: item,
    options: { bullet: true, fontSize, paraSpaceAfter, breakLine: true },
  }));
}

/**
 * Bullet size for a slide: little text reads larger. Few, short bullets
 * leave most of a 16:9 slide empty at body size (live finding, D-39).
 */
export function bulletFontSize(items: string[]): number {
  const chars = items.reduce((sum, item) => sum + item.length, 0);
  if (items.length <= 4 && chars <= 320) {
    return theme.size.bodySparse;
  }
  return theme.size.body;
}

function footer(s: Slide, sources: string[], page: number, total: number): void {
  s.addShape('line', {
    x: MARGIN,
    y: BOX.rule.y,
    w: CONTENT_W,
    h: 0,
    line: { color: theme.colors.rule, width: 0.75 },
  });
  if (sources.length > 0) {
    s.addText(
      `Sources: ${sources.join(', ')}`,
      base({
        x: MARGIN,
        y: BOX.footer.y,
        w: CONTENT_W - 1.2,
        h: BOX.footer.h,
        fontSize: theme.size.footer,
        color: theme.colors.muted,
        valign: 'middle',
      }),
    );
  }
  s.addText(
    `${page} / ${total}`,
    base({
      x: SLIDE_W - MARGIN - 1.0,
      y: BOX.footer.y,
      w: 1.0,
      h: BOX.footer.h,
      fontSize: theme.size.footer,
      color: theme.colors.muted,
      align: 'right',
      valign: 'middle',
    }),
  );
}

// ── Layouts ────────────────────────────────────────────────────────────────

function renderTitle(context: RenderContext, s: Slide, slide: SlideOf<'title'>): void {
  s.background = { color: theme.colors.primary };
  s.addShape('rect', {
    x: MARGIN,
    y: 2.15,
    w: 1.2,
    h: 0.08,
    fill: { color: theme.colors.accent },
    line: { color: theme.colors.accent, width: 0 },
  });
  s.addText(
    slide.title,
    base({
      x: MARGIN,
      y: 2.4,
      w: CONTENT_W,
      h: 1.6,
      fontSize: theme.size.titleSlide,
      bold: true,
      color: theme.colors.white,
    }),
  );
  if (slide.subtitle) {
    s.addText(
      slide.subtitle,
      base({
        x: MARGIN,
        y: 4.1,
        w: CONTENT_W,
        h: 0.8,
        fontSize: theme.size.titleSlideSubtitle,
        color: theme.colors.light,
      }),
    );
  }
  s.addText(
    `As of ${context.deck.asOf} · Report v${context.deck.sourceReportVersion}`,
    base({
      x: MARGIN,
      y: 5.1,
      w: CONTENT_W,
      h: 0.4,
      fontSize: 14,
      color: theme.colors.light,
    }),
  );
  if (theme.logo) {
    s.addImage({
      data: theme.logo.data,
      x: SLIDE_W - MARGIN - theme.logo.w,
      y: MARGIN,
      w: theme.logo.w,
      h: theme.logo.h,
      altText: 'Logo',
    });
  }
}

function renderSection(_context: RenderContext, s: Slide, slide: SlideOf<'section'>): void {
  s.addShape('rect', {
    x: 0,
    y: 0,
    w: 0.25,
    h: SLIDE_H,
    fill: { color: theme.colors.accent },
    line: { color: theme.colors.accent, width: 0 },
  });
  s.addText(
    slide.title,
    base({
      x: MARGIN + 0.4,
      y: 3.0,
      w: CONTENT_W - 0.4,
      h: 1.2,
      fontSize: theme.size.section,
      bold: true,
      color: theme.colors.primary,
      valign: 'middle',
    }),
  );
}

function renderBullets(s: Slide, slide: SlideOf<'bullets'>): void {
  slideTitle(s, slide.title);
  slideMessage(s, slide.message);
  const box = bodyBox(Boolean(slide.message));
  const fontSize = bulletFontSize(slide.bullets);
  s.addText(
    bulletParagraphs(slide.bullets, fontSize),
    base({ x: MARGIN, y: box.y + 0.15, w: CONTENT_W, h: box.h - 0.15, fontSize }),
  );
}

function renderTable(s: Slide, slide: SlideOf<'table'>): void {
  slideTitle(s, slide.title);
  slideMessage(s, slide.message);
  const box = bodyBox(Boolean(slide.message));
  const layout = fitTable(slide.columns, slide.rows, CONTENT_W, box.h);
  const header: PptxGenJS.TableRow = slide.columns.map((column) => ({
    text: column,
    options: {
      bold: true,
      color: theme.colors.white,
      fill: { color: theme.colors.primary },
    },
  }));
  const rows: PptxGenJS.TableRow[] = slide.rows.map((row, rowIndex) =>
    row.map((cell) => ({
      text: cell,
      options: {
        color: theme.colors.text,
        ...(rowIndex % 2 === 1 ? { fill: { color: theme.colors.light } } : {}),
      },
    })),
  );
  s.addTable([header, ...rows], {
    x: MARGIN,
    y: box.y,
    w: CONTENT_W,
    colW: layout.colW,
    rowH: layout.rowH,
    fontFace: theme.fontFace,
    fontSize: layout.fontSize,
    valign: 'middle',
    margin: TABLE_CELL_MARGIN,
    border: { type: 'solid', color: theme.colors.rule, pt: 0.5 },
    autoPage: false,
  });
}

/** Inner padding of a table cell, inches. */
const TABLE_CELL_MARGIN = 0.08;
/** Calibri's average glyph advance as a fraction of the font size (measured ~0.47). */
const AVG_CHAR_EM = 0.5;
const LINE_HEIGHT = 1.2;

export interface TableLayout {
  colW: number[];
  rowH: number[];
  fontSize: number;
  /** Estimated rendered height, inches. */
  height: number;
}

/**
 * Size a table to its box. Renderers grow rows to fit wrapped text, so a
 * table of long cells silently runs into the footer (live finding, D-39).
 * Columns get width in proportion to their longest content (with a floor so
 * short columns stay legible), then the font steps down until the estimated
 * height fits; the smallest size is used if nothing fits.
 */
export function fitTable(
  columns: string[],
  rows: string[][],
  width: number,
  maxHeight: number,
): TableLayout {
  const weights = columns.map((column, index) => {
    const longest = Math.max(column.length, ...rows.map((row) => (row[index] ?? '').length));
    return Math.min(Math.max(longest, 10), 70);
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const floor = Math.min(1.3, width / columns.length);
  let colW = weights.map((weight) => (weight / total) * width);
  const deficit = colW.reduce((sum, w) => sum + Math.max(0, floor - w), 0);
  if (deficit > 0) {
    const spare = colW.reduce((sum, w) => sum + Math.max(0, w - floor), 0);
    colW = colW.map((w) => (w < floor ? floor : w - ((w - floor) / spare) * deficit));
  }
  const sizes = [theme.size.table, theme.size.tableDense, 12, 11];
  let layout: TableLayout | undefined;
  for (const fontSize of sizes) {
    const rowH = [columns, ...rows].map((row) => estimateRowHeight(row, colW, fontSize));
    const height = rowH.reduce((sum, h) => sum + h, 0);
    layout = { colW, rowH, fontSize, height };
    if (height <= maxHeight) {
      break;
    }
  }
  return layout!;
}

function estimateRowHeight(row: string[], colW: number[], fontSize: number): number {
  const charW = (AVG_CHAR_EM * fontSize) / 72;
  const lines = row.map((cell, index) => {
    const inner = Math.max(0.2, (colW[index] ?? 1) - 2 * TABLE_CELL_MARGIN);
    const perLine = Math.max(1, Math.floor(inner / charW));
    return Math.max(1, Math.ceil(cell.length / perLine));
  });
  return (Math.max(...lines) * fontSize * LINE_HEIGHT) / 72 + 2 * TABLE_CELL_MARGIN;
}

function renderMetrics(_context: RenderContext, s: Slide, slide: SlideOf<'metrics'>): void {
  slideTitle(s, slide.title);
  const count = slide.metrics.length;
  const gap = 0.3;
  const cardW = (CONTENT_W - gap * (count - 1)) / count;
  const y = 2.3;
  const h = 3.6;
  // One size for every card, so the figures line up: the largest that keeps
  // the longest value on one line (live: "49% to 42%" wrapped at 40 pt).
  const valueSize = metricValueSize(
    slide.metrics.map((metric) => metric.value),
    cardW - 0.5,
  );
  slide.metrics.forEach((metric, index) => {
    const x = MARGIN + index * (cardW + gap);
    s.addShape('roundRect', {
      x,
      y,
      w: cardW,
      h,
      rectRadius: 0.1,
      fill: { color: theme.colors.light },
      line: { color: theme.colors.light, width: 0 },
    });
    s.addText(
      metric.value,
      base({
        x: x + 0.25,
        y: y + 0.4,
        w: cardW - 0.5,
        h: 1.1,
        fontSize: valueSize,
        bold: true,
        color: theme.colors.accent,
        valign: 'middle',
      }),
    );
    s.addText(
      metric.label,
      base({
        x: x + 0.25,
        y: y + 1.6,
        w: cardW - 0.5,
        h: 1.2,
        fontSize: theme.size.metricLabel,
      }),
    );
    if (metric.source) {
      s.addText(
        metric.source,
        base({
          x: x + 0.25,
          y: y + h - 0.6,
          w: cardW - 0.5,
          h: 0.4,
          fontSize: theme.size.footer,
          color: theme.colors.muted,
        }),
      );
    }
  });
}

/** Bold figures run about 0.55 em per character in Calibri/Arial. */
const FIGURE_CHAR_EM = 0.55;

/**
 * Font size for the metric values on one slide: the theme size, reduced
 * (not below 24 pt) until the longest value fits the card on one line.
 */
export function metricValueSize(values: string[], innerWidth: number): number {
  const longest = Math.max(1, ...values.map((value) => value.length));
  const fits = Math.floor((innerWidth * 72) / (longest * FIGURE_CHAR_EM));
  return Math.max(24, Math.min(theme.size.metricValue, fits));
}

function renderComparison(s: Slide, slide: SlideOf<'comparison'>): void {
  slideTitle(s, slide.title);
  const gap = 0.33;
  const colW = (CONTENT_W - gap) / 2;
  const y = BOX.bodyTall.y;
  [slide.left, slide.right].forEach((side, index) => {
    const x = MARGIN + index * (colW + gap);
    s.addShape('rect', {
      x,
      y,
      w: colW,
      h: 0.06,
      fill: { color: index === 0 ? theme.colors.primary : theme.colors.accent },
      line: { color: index === 0 ? theme.colors.primary : theme.colors.accent, width: 0 },
    });
    s.addText(
      side.heading,
      base({
        x,
        y: y + 0.15,
        w: colW,
        h: 0.6,
        fontSize: theme.size.comparisonHeading,
        bold: true,
        color: theme.colors.primary,
        valign: 'middle',
      }),
    );
    s.addText(
      bulletParagraphs(side.bullets, theme.size.comparisonBody),
      base({
        x,
        y: y + 0.9,
        w: colW,
        h: BOX.bodyTall.h - 0.9,
        fontSize: theme.size.comparisonBody,
      }),
    );
  });
}

/** Small all-caps label above a block (RECOMMENDATION, WHY). */
function blockLabel(s: Slide, text: string, x: number, y: number, w: number): void {
  s.addText(
    text.toUpperCase(),
    base({
      x,
      y,
      w,
      h: 0.3,
      fontSize: theme.size.label,
      bold: true,
      color: theme.colors.accent,
      charSpacing: 1,
      valign: 'middle',
    }),
  );
}

function renderDecision(s: Slide, slide: SlideOf<'decision'>): void {
  slideTitle(s, slide.title);
  // The recommendation in a panel with an accent bar, then the evidence.
  const panelY = 1.65;
  const panelH = 1.75;
  s.addShape('rect', {
    x: MARGIN,
    y: panelY,
    w: CONTENT_W,
    h: panelH,
    fill: { color: theme.colors.light },
    line: { color: theme.colors.light, width: 0 },
  });
  s.addShape('rect', {
    x: MARGIN,
    y: panelY,
    w: 0.12,
    h: panelH,
    fill: { color: theme.colors.accent },
    line: { color: theme.colors.accent, width: 0 },
  });
  blockLabel(s, 'Recommendation', MARGIN + 0.4, panelY + 0.2, CONTENT_W - 0.6);
  s.addText(
    slide.decision,
    base({
      x: MARGIN + 0.4,
      y: panelY + 0.5,
      w: CONTENT_W - 0.7,
      h: panelH - 0.65,
      fontSize: theme.size.decision,
      bold: true,
      color: theme.colors.primary,
      valign: 'middle',
    }),
  );
  const evidenceY = panelY + panelH + 0.35;
  blockLabel(s, 'Why', MARGIN, evidenceY, CONTENT_W);
  s.addText(
    bulletParagraphs(slide.evidence, theme.size.evidence),
    base({
      x: MARGIN,
      y: evidenceY + 0.4,
      w: CONTENT_W,
      h: BOX.rule.y - (evidenceY + 0.4) - 0.15,
      fontSize: theme.size.evidence,
    }),
  );
}

function renderAsk(s: Slide, slide: SlideOf<'ask'>): void {
  slideTitle(s, slide.title);
  // One numbered card per ask: what we need, then owner and timing.
  const count = slide.asks.length;
  const gap = 0.3;
  const cardW = (CONTENT_W - gap * (count - 1)) / count;
  const y = 1.9;
  const h = 4.4;
  slide.asks.forEach((ask, index) => {
    const x = MARGIN + index * (cardW + gap);
    s.addShape('rect', {
      x,
      y,
      w: cardW,
      h,
      fill: { color: theme.colors.light },
      line: { color: theme.colors.light, width: 0 },
    });
    s.addShape('rect', {
      x,
      y,
      w: cardW,
      h: 0.08,
      fill: { color: theme.colors.primary },
      line: { color: theme.colors.primary, width: 0 },
    });
    s.addShape('ellipse', {
      x: x + 0.3,
      y: y + 0.35,
      w: 0.6,
      h: 0.6,
      fill: { color: theme.colors.accent },
      line: { color: theme.colors.accent, width: 0 },
    });
    s.addText(
      String(index + 1),
      base({
        x: x + 0.3,
        y: y + 0.35,
        w: 0.6,
        h: 0.6,
        fontSize: 20,
        bold: true,
        color: theme.colors.white,
        align: 'center',
        valign: 'middle',
      }),
    );
    s.addText(
      ask.ask,
      base({
        x: x + 0.3,
        y: y + 1.2,
        w: cardW - 0.6,
        h: 1.9,
        fontSize: theme.size.ask,
        bold: true,
        color: theme.colors.primary,
      }),
    );
    const meta: PptxGenJS.TextProps[] = [];
    if (ask.owner) {
      meta.push({ text: `Owner: ${ask.owner}`, options: { breakLine: true } });
    }
    if (ask.due) {
      meta.push({ text: `By: ${ask.due}`, options: { breakLine: true } });
    }
    if (meta.length > 0) {
      s.addText(
        meta,
        base({
          x: x + 0.3,
          y: y + h - 1.1,
          w: cardW - 0.6,
          h: 0.8,
          fontSize: theme.size.askMeta,
          color: theme.colors.muted,
          valign: 'bottom',
        }),
      );
    }
  });
}

function renderSources(s: Slide, slide: SlideOf<'sources'>): void {
  slideTitle(s, slide.title);
  const half = Math.ceil(slide.items.length / 2);
  const columns = slide.items.length > 8 ? [slide.items.slice(0, half), slide.items.slice(half)] : [slide.items];
  const gap = 0.33;
  const colW = columns.length === 2 ? (CONTENT_W - gap) / 2 : CONTENT_W;
  columns.forEach((items, index) => {
    s.addText(
      items.map((item) => ({
        text: item,
        options: { fontSize: theme.size.sources, paraSpaceAfter: 4, breakLine: true },
      })),
      base({
        x: MARGIN + index * (colW + gap),
        y: BOX.bodyTall.y,
        w: colW,
        h: BOX.bodyTall.h,
        fontSize: theme.size.sources,
        color: theme.colors.text,
      }),
    );
  });
}
