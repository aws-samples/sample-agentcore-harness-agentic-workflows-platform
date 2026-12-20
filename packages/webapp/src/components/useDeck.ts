/**
 * useDeck — slide deck state for one run's report version (D-39).
 *
 * Loads every deck for the run once, polls while the version on screen has
 * a job in flight, starts a job on request, and downloads a finished deck
 * through the same presigned-URL path as report artifacts. The button logic
 * itself lives in the pure `deckButtonState` (unit-tested).
 */
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type DeckRecord } from '../api';
import {
  DECK_POLL_MS,
  deckButtonState,
  deckFileName,
  deckForVersion,
  type DeckButtonState,
} from '../deck';

export interface DeckControls {
  state: DeckButtonState;
  /** True while the POST that starts a job or the download is in flight. */
  busy: boolean;
  /** A failure starting or downloading (job failures arrive in `state`). */
  actionError: string | null;
  clearActionError: () => void;
  generate: () => Promise<void>;
  download: () => Promise<void>;
}

export function useDeck(runId: string, version: number | null): DeckControls {
  const [enabled, setEnabled] = useState(false);
  const [decks, setDecks] = useState<DeckRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const result = await api.listDecks(runId);
    setEnabled(result.enabled);
    setDecks(result.decks);
  }, [runId]);

  // Initial load. A failure hides the button rather than breaking the page.
  useEffect(() => {
    let cancelled = false;
    api
      .listDecks(runId)
      .then((result) => {
        if (!cancelled) {
          setEnabled(result.enabled);
          setDecks(result.decks);
        }
      })
      .catch((error: unknown) => {
        console.warn('deck list failed', error);
        if (!cancelled) {
          setEnabled(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [runId]);

  const record = version === null ? undefined : deckForVersion(decks, version);
  const state: DeckButtonState =
    version === null ? { kind: 'hidden' } : deckButtonState(enabled, record);

  // Poll while this version's deck is being generated.
  const generating = state.kind === 'generating';
  useEffect(() => {
    if (!generating) {
      return undefined;
    }
    const timer = setInterval(() => {
      refresh().catch((error: unknown) => console.warn('deck poll failed', error));
    }, DECK_POLL_MS);
    return () => clearInterval(timer);
  }, [generating, refresh]);

  const generate = useCallback(async () => {
    if (version === null) {
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      const { deck } = await api.createDeck(runId, version);
      setDecks((current) => [...current.filter((item) => item.version !== deck.version), deck]);
    } catch (error) {
      setActionError(
        error instanceof ApiError ? error.message : 'could not start the deck — please try again',
      );
    } finally {
      setBusy(false);
    }
  }, [runId, version]);

  const download = useCallback(async () => {
    if (state.kind !== 'download' || version === null) {
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      const { url } = await api.getArtifactUrl(runId, state.artifactKey);
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`deck download failed: HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = deckFileName(version);
      anchor.click();
      URL.revokeObjectURL(objectUrl);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'deck download failed');
    } finally {
      setBusy(false);
    }
  }, [runId, version, state]);

  return {
    state,
    busy,
    actionError,
    clearActionError: () => setActionError(null),
    generate,
    download,
  };
}
