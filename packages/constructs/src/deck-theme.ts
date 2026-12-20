/**
 * Deck theme files (D-39): a workload's slide branding as one JSON file.
 *
 *   {
 *     "fontFace": "Arial",
 *     "colors": { "primary": "5B0E2D", "accent": "C8102E" },
 *     "logo": { "file": "logo.png", "width": 1.6, "height": 0.5 }
 *   }
 *
 * Every field is optional. `logo.file` is a PNG or JPEG, relative to the
 * theme file; it is embedded as a data URI so the deck job needs no extra
 * S3 access. Read at synth time by the stack and by the local preview
 * script, so a bad theme fails `cdk synth` with a readable message instead
 * of producing a broken deck.
 */
import { readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import {
  DECK_LOGO_MAX_CHARS,
  DeckThemeSchema,
  type DeckTheme,
} from '@agentic-platform/plan-schema';

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

/** Read and validate a theme file into the runtime DeckTheme shape. */
export function loadDeckThemeFile(file: string): DeckTheme {
  const themePath = path.resolve(file);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(themePath, 'utf8'));
  } catch (error) {
    throw new Error(
      `deck theme ${themePath}: cannot read it as JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`deck theme ${themePath}: must be a JSON object`);
  }
  const input = { ...(raw as Record<string, unknown>) };
  const logo = input.logo as { file?: unknown; width?: unknown; height?: unknown } | undefined;
  if (logo !== undefined) {
    if (typeof logo !== 'object' || logo === null || typeof logo.file !== 'string') {
      throw new Error(`deck theme ${themePath}: logo must be { "file": "<png or jpeg>", "width": <in>, "height": <in> }`);
    }
    const logoPath = path.resolve(path.dirname(themePath), logo.file);
    const type = IMAGE_TYPES[path.extname(logoPath).toLowerCase()];
    if (!type) {
      throw new Error(`deck theme ${themePath}: logo ${logo.file} must be a .png, .jpg or .jpeg file`);
    }
    try {
      statSync(logoPath);
    } catch {
      throw new Error(`deck theme ${themePath}: logo file not found: ${logoPath}`);
    }
    const data = `${type};base64,${readFileSync(logoPath).toString('base64')}`;
    if (data.length > DECK_LOGO_MAX_CHARS) {
      throw new Error(
        `deck theme ${themePath}: logo ${logo.file} is too large — use an image under about 70 KB`,
      );
    }
    input.logo = { data, width: logo.width, height: logo.height };
  }
  const parsed = DeckThemeSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new Error(`deck theme ${themePath} is invalid:\n  ${issues.join('\n  ')}`);
  }
  return parsed.data;
}
