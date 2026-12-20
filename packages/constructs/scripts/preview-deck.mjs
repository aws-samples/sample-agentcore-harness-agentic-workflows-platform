#!/usr/bin/env node
/**
 * Render a slide deck locally, to check a theme or a renderer change before
 * deploying (D-39). No AWS access, no model call.
 *
 *   npm run build -w @agentic-platform/constructs
 *   npm run preview-deck -w @agentic-platform/constructs -- \
 *     [--theme <theme.json>] [--deck <deck.json>] [--out <file.pptx>] [--png]
 *
 *   --theme  A theme file (same format as -c deckThemeFile). Default: none,
 *            which renders the platform default look.
 *   --deck   A deck JSON: a deployed deck's deck.v<n>.json, or the bundled
 *            sample (scripts/sample-deck.json, every layout). Default: sample.
 *   --out    Output .pptx. Default: ./deck-preview.pptx
 *   --png    Also write one PNG per slide next to the .pptx. Needs
 *            LibreOffice (soffice) and poppler (pdftoppm) on PATH.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

// `npm run -w` runs this from the package folder; resolve the user's paths
// from where they ran npm (INIT_CWD) instead.
const callerDir = process.env.INIT_CWD ?? process.cwd();
const fromCaller = (file) => path.resolve(callerDir, file);

let renderDeck;
let loadDeckThemeFile;
let DeckSchema;
try {
  ({ renderDeck } = require('../dist/handlers-src/lib/deck-render.js'));
  ({ loadDeckThemeFile } = require('../dist/src/deck-theme.js'));
  ({ DeckSchema } = require('@agentic-platform/plan-schema'));
} catch {
  console.error('Build first: npm run build -w @agentic-platform/plan-schema && npm run build -w @agentic-platform/constructs');
  process.exit(1);
}

const deckFile = arg('deck') ? fromCaller(arg('deck')) : path.join(here, 'sample-deck.json');
const themeFile = arg('theme') ? fromCaller(arg('theme')) : undefined;
const out = fromCaller(arg('out') ?? 'deck-preview.pptx');

const parsed = DeckSchema.safeParse(JSON.parse(readFileSync(deckFile, 'utf8')));
if (!parsed.success) {
  console.error(`${deckFile} is not a valid deck:`);
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}
let theme;
try {
  theme = themeFile ? loadDeckThemeFile(themeFile) : undefined;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

writeFileSync(out, await renderDeck(parsed.data, theme));
console.log(`Wrote ${out} (${parsed.data.slides.length} slides, ${themeFile ? `theme ${themeFile}` : 'default look'})`);

if (process.argv.includes('--png')) {
  const dir = path.dirname(out);
  const base = path.basename(out, '.pptx');
  try {
    execFileSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', dir, out], { stdio: 'ignore' });
    execFileSync('pdftoppm', ['-r', '60', '-png', path.join(dir, `${base}.pdf`), path.join(dir, base)]);
    console.log(`Wrote ${path.join(dir, `${base}-*.png`)} (LibreOffice render; fonts may be substituted)`);
  } catch {
    console.error('PNG export needs LibreOffice (soffice) and poppler (pdftoppm) on PATH. The .pptx was still written.');
    process.exit(1);
  }
}
