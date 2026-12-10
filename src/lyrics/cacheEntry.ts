import { type LyricLine } from "./parseLrc";

// Bump when the translation pipeline changes enough that older entries should be redone.
// Entries written before versions existed read as 1.
export const TRANSLATION_VERSION = 3;

export interface CachedEntry {
  lines: LyricLine[];
  perLine: (string | null)[];
  // Written only for plain (unsynced) entries, so every row without it, old or new, is synced.
  plain?: boolean;
  // Manual "No lyrics for this song" override: shown as instrumental, never looked up.
  instrumental?: boolean;
  // Written only as false, for lyrics a lookup cached before they were translated (the track
  // had changed, or Ollama failed). Explicit, so an all-English song whose perLine is all null
  // never reads as untranslated.
  translated?: boolean;
  version?: number;
}

export const noLyricsEntry = (): CachedEntry => ({ lines: [], perLine: [], instrumental: true });

export const translatedEntry = (
  lines: LyricLine[],
  perLine: (string | null)[],
  plain: boolean,
): CachedEntry => ({
  lines,
  perLine,
  version: TRANSLATION_VERSION,
  ...(plain ? { plain: true } : {}),
});

export const lyricsOnlyEntry = (lines: LyricLine[], plain: boolean): CachedEntry => ({
  lines,
  perLine: [],
  translated: false,
  ...(plain ? { plain: true } : {}),
});

// Shown at once, then translated like a fresh lookup (streamed), not upgraded.
export const isUntranslated = (entry: CachedEntry): boolean => entry.translated === false;

// An older translation is shown at once and redone in the background.
export const needsUpgrade = (entry: CachedEntry): boolean =>
  !entry.instrumental &&
  !isUntranslated(entry) &&
  entry.lines.length > 0 &&
  (entry.version ?? 1) < TRANSLATION_VERSION;
