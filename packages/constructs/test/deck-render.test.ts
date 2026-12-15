/**
 * Deck renderer: a fixture deck using every layout renders to a valid
 * OOXML package with one slide part per slide, the slide text, speaker
 * notes, and a native table.
 */
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { renderDeck } from '../handlers-src/lib/deck-render';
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
    expect(xml[0]).not.toContain('1 / 8'); // no footer on the title slide
    expect(xml[1]).toContain('Premium red is growing while mainstream volume declines');
    expect(xml[1]).toContain('Mainstream volume fell 4% [3]');
    expect(xml[1]).toContain('Sources: [2], [3]');
    expect(xml[1]).toContain('2 / 8');
    expect(xml[1]).toContain('<a:buChar'); // native bullets
    expect(xml[2]).toContain('<a:tbl>');
    expect(xml[2]).toContain('Launched no/low line');
    expect(xml[3]).toContain('$4.5bn');
    expect(xml[5]).toContain('Opportunities');
    expect(xml[7]).toContain('[4] Retail scan');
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
  });

  it('records the deck title and source version in document properties', async () => {
    const zip = await unzip(await renderDeck(FIXTURE_DECK));
    const core = await zip.file('docProps/core.xml')!.async('string');
    expect(core).toContain('Australian wine market brief');
    expect(core).toContain('Built from report version 2');
  });
});
