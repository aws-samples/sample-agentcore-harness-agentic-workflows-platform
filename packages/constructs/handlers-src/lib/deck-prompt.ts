/**
 * Deck generator request messages (D-39).
 *
 * The outline format travels in the USER message, not the harness system
 * prompt: a per-invocation systemPrompt REPLACES the configured prompt, so
 * an admin prompt override in Settings would otherwise drop the format and
 * break the parser. The workload.yaml prompt covers audience and style only.
 */
import { deckOutlineFormatSpec } from '@agentic-platform/plan-schema';
import { temporalGroundingBlock } from './prompt-context';

/** Report characters sent to the agent; longer reports are truncated. */
export const DECK_REPORT_MAX_CHARS = 60_000;

export function buildDeckRequest(args: {
  reportMarkdown: string;
  reportVersion: number;
  now?: Date;
}): string {
  const report =
    args.reportMarkdown.length <= DECK_REPORT_MAX_CHARS
      ? args.reportMarkdown
      : `${args.reportMarkdown.slice(0, DECK_REPORT_MAX_CHARS)}\n\n[report truncated at ${DECK_REPORT_MAX_CHARS} characters]`;
  return [
    '# Context',
    `${temporalGroundingBlock(args.now)} Date the deck as of today.`,
    '# Task',
    'Turn the report below into a slide deck outline. Use only what the report says: no new facts, figures or sources.',
    '# Report',
    `Report version ${args.reportVersion}:`,
    report,
    '# Output format',
    deckOutlineFormatSpec(),
    'Return ONLY the outline: nothing before the first "=== slide:" line and nothing after the last slide.',
  ].join('\n\n');
}

/** Second turn in the same session: the agent sees its first attempt. */
export function buildDeckRepairRequest(issues: string[]): string {
  return [
    '# Repair',
    'Your outline failed validation. Fix ONLY these issues and return the complete outline again, in the same format:',
    ...issues.slice(0, 20).map((issue) => `- ${issue}`),
  ].join('\n');
}
