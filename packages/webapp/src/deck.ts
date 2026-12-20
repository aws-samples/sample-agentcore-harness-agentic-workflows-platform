/**
 * Slide deck button state (D-39), kept pure so it is unit-tested without a
 * DOM. ReportWorkspace renders whatever this returns for the report version
 * on screen.
 */
import { DECK_JOB_STALE_MINUTES, type DeckRecord } from '@agentic-platform/plan-schema';

export type DeckButtonState =
  /** The deployment has no deck_generator agent. */
  | { kind: 'hidden' }
  /** No deck for this version yet. */
  | { kind: 'generate' }
  /** A job is pending or running; poll until it settles. */
  | { kind: 'generating' }
  | { kind: 'download'; artifactKey: string; warnings: string[] }
  | { kind: 'retry'; error: string };

/** Poll interval while a deck is being generated. */
export const DECK_POLL_MS = 4_000;

/**
 * The button for one report version. A pending/running record older than
 * the server's stale window is treated as failed, because the server will
 * replace it on the next request; without this the UI would spin forever on
 * a job that died.
 */
export function deckButtonState(
  enabled: boolean,
  record: DeckRecord | undefined,
  now: Date = new Date(),
): DeckButtonState {
  if (!enabled) {
    return { kind: 'hidden' };
  }
  if (!record) {
    return { kind: 'generate' };
  }
  switch (record.status) {
    case 'succeeded':
      return record.artifactKey
        ? { kind: 'download', artifactKey: record.artifactKey, warnings: record.warnings ?? [] }
        : { kind: 'retry', error: 'the deck finished without a file — please try again' };
    case 'failed':
      return { kind: 'retry', error: record.error ?? 'the deck could not be generated' };
    default: {
      const ageMinutes = (now.getTime() - Date.parse(record.createdAt)) / 60_000;
      return ageMinutes > DECK_JOB_STALE_MINUTES
        ? { kind: 'retry', error: 'deck generation stopped responding — please try again' }
        : { kind: 'generating' };
    }
  }
}

/** Same naming as the Markdown download: report.pptx, report.v2.pptx, … */
export function deckFileName(version: number): string {
  return version === 1 ? 'report.pptx' : `report.v${version}.pptx`;
}

/** Pick one version's deck out of the list the API returns. */
export function deckForVersion(
  decks: DeckRecord[],
  version: number,
): DeckRecord | undefined {
  return decks.find((deck) => deck.version === version);
}

/** Button text for each visible state. */
export function deckButtonLabel(state: DeckButtonState): string {
  switch (state.kind) {
    case 'generating':
      return 'Generating deck…';
    case 'download':
      return 'Download .pptx';
    case 'retry':
      return 'Retry deck';
    default:
      return 'Generate deck';
  }
}
