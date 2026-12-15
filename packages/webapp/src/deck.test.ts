import { describe, expect, it } from 'vitest';
import type { DeckRecord } from '@agentic-platform/plan-schema';
import { deckButtonLabel, deckButtonState, deckFileName, deckForVersion } from './deck';

const NOW = new Date('2026-12-16T10:00:00Z');
const record = (overrides: Partial<DeckRecord>): DeckRecord => ({
  runId: 'r1',
  version: 1,
  jobId: 'j1',
  status: 'pending',
  createdAt: '2026-12-16T09:58:00Z',
  ...overrides,
});

describe('deckButtonState', () => {
  it('hides the button when the deployment has no deck generator', () => {
    expect(deckButtonState(false, record({ status: 'succeeded' }), NOW)).toEqual({ kind: 'hidden' });
  });

  it('offers generation when the version has no deck', () => {
    expect(deckButtonState(true, undefined, NOW)).toEqual({ kind: 'generate' });
  });

  it('shows progress while a recent job is pending or running', () => {
    expect(deckButtonState(true, record({ status: 'pending' }), NOW)).toEqual({ kind: 'generating' });
    expect(deckButtonState(true, record({ status: 'running' }), NOW)).toEqual({ kind: 'generating' });
  });

  it('offers retry once a job has outlived the stale window', () => {
    const stale = record({ status: 'running', createdAt: '2026-12-16T09:40:00Z' });
    expect(deckButtonState(true, stale, NOW)).toMatchObject({ kind: 'retry' });
  });

  it('offers the download with any faithfulness warnings', () => {
    const done = record({
      status: 'succeeded',
      artifactKey: 'artifacts/wf/r1/deck.v1.pptx',
      warnings: ['slide 3: "18%" does not appear in the report'],
    });
    expect(deckButtonState(true, done, NOW)).toEqual({
      kind: 'download',
      artifactKey: 'artifacts/wf/r1/deck.v1.pptx',
      warnings: ['slide 3: "18%" does not appear in the report'],
    });
  });

  it('shows the server’s failure reason with a retry', () => {
    expect(deckButtonState(true, record({ status: 'failed', error: 'too long' }), NOW)).toEqual({
      kind: 'retry',
      error: 'too long',
    });
  });
});

describe('deck helpers', () => {
  it('names files like the Markdown download', () => {
    expect(deckFileName(1)).toBe('report.pptx');
    expect(deckFileName(3)).toBe('report.v3.pptx');
  });
  it('picks the deck for the version on screen', () => {
    const decks = [record({ version: 1 }), record({ version: 2, jobId: 'j2' })];
    expect(deckForVersion(decks, 2)?.jobId).toBe('j2');
    expect(deckForVersion(decks, 3)).toBeUndefined();
  });
});

describe('deckButtonLabel', () => {
  it('labels each state', () => {
    expect(deckButtonLabel({ kind: 'generate' })).toBe('Generate deck');
    expect(deckButtonLabel({ kind: 'generating' })).toBe('Generating deck…');
    expect(deckButtonLabel({ kind: 'download', artifactKey: 'k', warnings: [] })).toBe('Download .pptx');
    expect(deckButtonLabel({ kind: 'retry', error: 'x' })).toBe('Retry deck');
  });
});
