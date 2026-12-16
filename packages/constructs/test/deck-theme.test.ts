/**
 * Deck theme files (D-39): loading, validation messages, and the renderer
 * applying a theme's colours, font and logo.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { loadDeckThemeFile } from '../src/deck-theme';
import { renderDeck, resolveDeckTheme, DEFAULT_DECK_THEME } from '../handlers-src/lib/deck-render';
import { FIXTURE_DECK } from './fixtures/deck';

/** A valid 1×1 transparent PNG. */
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

function themeDir(theme: unknown, files: Record<string, Buffer> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'deck-theme-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content);
  }
  writeFileSync(path.join(dir, 'theme.json'), JSON.stringify(theme));
  return path.join(dir, 'theme.json');
}

describe('loadDeckThemeFile', () => {
  it('loads colours, font and a logo relative to the theme file', () => {
    const file = themeDir(
      {
        fontFace: 'Arial',
        colors: { primary: '5B0E2D', accent: 'c8102e' },
        logo: { file: 'logo.png', width: 1.6, height: 0.5 },
      },
      { 'logo.png': PNG_1PX },
    );
    const theme = loadDeckThemeFile(file);
    expect(theme.fontFace).toBe('Arial');
    expect(theme.colors).toEqual({ primary: '5B0E2D', accent: 'c8102e' });
    expect(theme.logo?.data.startsWith('image/png;base64,iVBOR')).toBe(true);
    expect(theme.logo).toMatchObject({ width: 1.6, height: 0.5 });
  });

  it('accepts an empty theme (platform default look)', () => {
    expect(loadDeckThemeFile(themeDir({}))).toEqual({});
  });

  it('explains a bad colour, an unknown key and an unknown colour name', () => {
    expect(() => loadDeckThemeFile(themeDir({ colors: { primary: '#5B0E2D' } }))).toThrow(
      /colors\.primary: must be a 6-digit hex colour without "#"/,
    );
    expect(() => loadDeckThemeFile(themeDir({ font: 'Arial' }))).toThrow(/is invalid/);
    expect(() => loadDeckThemeFile(themeDir({ colors: { background: 'FFFFFF' } }))).toThrow(
      /colors/,
    );
  });

  it('explains logo problems', () => {
    expect(() =>
      loadDeckThemeFile(themeDir({ logo: { file: 'missing.png', width: 1, height: 0.5 } })),
    ).toThrow(/logo file not found/);
    expect(() =>
      loadDeckThemeFile(themeDir({ logo: { file: 'logo.svg', width: 1, height: 0.5 } }, { 'logo.svg': Buffer.from('<svg/>') })),
    ).toThrow(/must be a \.png, \.jpg or \.jpeg file/);
    expect(() =>
      loadDeckThemeFile(themeDir({ logo: { file: 'big.png', width: 1, height: 0.5 } }, { 'big.png': Buffer.alloc(90_000, 1) })),
    ).toThrow(/too large/);
    expect(() =>
      loadDeckThemeFile(themeDir({ logo: { file: 'logo.png', width: 9, height: 0.5 } }, { 'logo.png': PNG_1PX })),
    ).toThrow(/logo\.width/);
  });

  it('explains a file that is not JSON', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'deck-theme-'));
    writeFileSync(path.join(dir, 'theme.json'), '{ not json');
    expect(() => loadDeckThemeFile(path.join(dir, 'theme.json'))).toThrow(/cannot read it as JSON/);
  });
});

describe('themed rendering', () => {
  it('keeps the defaults for anything a theme leaves out', () => {
    const resolved = resolveDeckTheme({ colors: { primary: '5B0E2D' } });
    expect(resolved.colors.primary).toBe('5B0E2D');
    expect(resolved.colors.accent).toBe(DEFAULT_DECK_THEME.colors.accent);
    expect(resolved.fontFace).toBe(DEFAULT_DECK_THEME.fontFace);
    expect(resolved.size).toEqual(DEFAULT_DECK_THEME.size);
  });

  it('applies the colours, font and logo to the slides', async () => {
    const theme = loadDeckThemeFile(
      themeDir(
        { fontFace: 'Arial', colors: { primary: '5B0E2D', accent: 'C8102E' }, logo: { file: 'logo.png', width: 1.6, height: 0.5 } },
        { 'logo.png': PNG_1PX },
      ),
    );
    const zip = await JSZip.loadAsync(await renderDeck(FIXTURE_DECK, theme));
    const title = await zip.file('ppt/slides/slide1.xml')!.async('string');
    const bullets = await zip.file('ppt/slides/slide2.xml')!.async('string');
    expect(title).toContain('<a:srgbClr val="5B0E2D"/>'); // title-slide background
    expect(title).toContain('<p:pic>'); // the logo
    expect(Object.keys(zip.files).some((name) => name.startsWith('ppt/media/'))).toBe(true);
    expect(bullets).toContain('typeface="Arial"');
    expect(bullets).not.toContain('typeface="Calibri"');
    expect(bullets).toContain('val="C8102E"'); // the key message line
  });

  it('renders the default look when no theme is given, even after a themed render', async () => {
    await renderDeck(FIXTURE_DECK, { colors: { primary: '5B0E2D' } });
    const zip = await JSZip.loadAsync(await renderDeck(FIXTURE_DECK));
    const title = await zip.file('ppt/slides/slide1.xml')!.async('string');
    expect(title).toContain(`<a:srgbClr val="${DEFAULT_DECK_THEME.colors.primary}"/>`);
    expect(title).not.toContain('<p:pic>');
  });
});
