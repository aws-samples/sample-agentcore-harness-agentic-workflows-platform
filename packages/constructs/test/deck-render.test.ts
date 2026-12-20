/**
 * Deck renderer: a fixture deck using every layout renders to a valid
 * OOXML package with one slide part per slide, the slide text, speaker
 * notes, and a native table.
 */
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { bulletFontSize, fitTable, metricValueSize, renderDeck } from '../handlers-src/lib/deck-render';
import { FIXTURE_DECK } from './fixtures/deck';

async function unzip(buffer: Buffer): Promise<JSZip> {
  return JSZip.loadAsync(buffer);
}

function slideParts(zip: JSZip): string[] {
  return Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
}

describe('renderDeck', () => {
  it('writes one slide part per slide on a 16:9 wide canvas', async () => {
    const zip = await unzip(await renderDeck(FIXTURE_DECK));
    expect(slideParts(zip)).toHaveLength(FIXTURE_DECK.slides.length);
    const presentation = await zip.file('ppt/presentation.xml')!.async('string');
    // LAYOUT_WIDE = 13.333 × 7.5 in = 12192000 × 6858000 EMU.
    expect(presentation).toContain('cx="12192000"');
    expect(presentation).toContain('cy="6858000"');
  });

  it('puts each slide’s text, page number and sources on the slide', async () => {
    const zip = await unzip(await renderDeck(FIXTURE_DECK));
    const parts = slideParts(zip);
    const xml = await Promise.all(parts.map((part) => zip.file(part)!.async('string')));
    expect(xml[0]).toContain('Australian wine market brief');
    expect(xml[0]).toContain('As of 2026-12-16 · Report v2');
    expect(xml[0]).not.toContain('1 / 10'); // no footer on the title slide
    expect(xml[1]).toContain('Premium red is growing while mainstream volume declines');
    expect(xml[1]).toContain('Mainstream volume fell 4% [3]');
    expect(xml[1]).toContain('Sources: [2], [3]');
    expect(xml[1]).toContain('2 / 10');
    expect(xml[1]).toContain('<a:buChar'); // native bullets
    expect(xml[2]).toContain('<a:tbl>');
    expect(xml[2]).toContain('Launched no/low line');
    expect(xml[3]).toContain('$4.5bn');
    expect(xml[5]).toContain('Opportunities');
    expect(xml[7]).toContain('RECOMMENDATION');
    expect(xml[7]).toContain('Shift promotional spend to the A$35+ tier from Q3');
    expect(xml[7]).toContain('WHY');
    expect(xml[8]).toContain('Approve the brand data pack');
    expect(xml[8]).toContain('Owner: Brand Marketing');
    expect(xml[8]).toContain('By: Within 2 weeks');
    expect(xml[9]).toContain('[4] Retail scan');
  });

  it('writes speaker notes for slides that have them', async () => {
    const zip = await unzip(await renderDeck(FIXTURE_DECK));
    const notes = await Promise.all(
      Object.keys(zip.files)
        .filter((name) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name))
        .map((name) => zip.file(name)!.async('string')),
    );
    const all = notes.join('\n');
    expect(all).toContain('Open with the decision we need.');
    expect(all).toContain('Lead with the 12% figure.');
    expect(all).toContain('This is the one decision we are asking for today.');
  });

  it('records the deck title and source version in document properties', async () => {
    const zip = await unzip(await renderDeck(FIXTURE_DECK));
    const core = await zip.file('docProps/core.xml')!.async('string');
    expect(core).toContain('Australian wine market brief');
    expect(core).toContain('Built from report version 2');
  });
});

describe('fitTable', () => {
  const width = 12.133;
  it('keeps the full font and sums column widths to the table width for a short table', () => {
    const layout = fitTable(['A', 'B'], [['x', 'y']], width, 4.4);
    expect(layout.fontSize).toBe(16);
    expect(layout.colW.reduce((sum, w) => sum + w, 0)).toBeCloseTo(width, 5);
  });
  it('steps the font down until long cells fit the body box (live overflow, D-39)', () => {
    const long = 'Pinot Noir, rosé and prosecco gaining at Endeavour banners. Shiraz down 1.3 share points since 2018 (undated snippet)';
    const rows = Array.from({ length: 7 }, () => ['Lighter, fresher styles', long, 'Up for lighter', 'Competitive threat']);
    const layout = fitTable(['Trend', 'Evidence', 'Direction', 'Relevance'], rows, width, 4.4);
    expect(layout.fontSize).toBeLessThan(16);
    expect(layout.fontSize).toBeGreaterThanOrEqual(11);
    expect(layout.height).toBeLessThanOrEqual(4.4);
    // The long column gets the most width.
    expect(Math.max(...layout.colW)).toBe(layout.colW[1]);
    expect(layout.rowH).toHaveLength(8);
  });
});

describe('bullet text', () => {
  it('reads larger on sparse slides and at body size on fuller ones', () => {
    expect(bulletFontSize(['What is happening: premium up 7%', 'What it means: we are exposed'])).toBe(24);
    expect(bulletFontSize(Array.from({ length: 4 }, () => 'x'.repeat(90)))).toBe(20);
  });

  it('writes at most one paragraph-properties element per paragraph (valid OOXML)', async () => {
    const zip = await JSZip.loadAsync(await renderDeck(FIXTURE_DECK));
    const parts = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    for (const part of parts) {
      const xml = await zip.file(part)!.async('string');
      for (const paragraph of xml.match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []) {
        expect((paragraph.match(/<a:pPr[ >]/g) ?? []).length, part).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('metricValueSize', () => {
  it('keeps short figures at full size and shrinks long ones to fit one line', () => {
    expect(metricValueSize(['12%', '$4.5bn'], 2.5)).toBe(40);
    // "49% to 42%" in a four-card row (~2.4 in inside) wrapped at 40 pt live.
    const size = metricValueSize(['19%', '-44%', '49% to 42%'], 2.4);
    expect(size).toBeLessThan(40);
    expect(size).toBeGreaterThanOrEqual(24);
    expect((10 * size * 0.55) / 72).toBeLessThanOrEqual(2.4);
  });
});
