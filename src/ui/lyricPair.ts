// What one lyric pair shows. Translation-first: the big line is the meaning in English, and a
// foreign original sits above it as a caption.
export interface PairParts {
  caption: string | null;
  // null: a placeholder bar holds the place of a translation still on its way.
  main: string | null;
}

// True when the model returned the line effectively unchanged (English pass-through).
// Normalized so minor casing/punctuation changes from the model don't show doubled lines.
export function collapseEnglish(translation: string, original: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .trim()
      .replace(/[.,!?;:'"''"…-]+$/, "");
  return norm(translation) === norm(original);
}

// awaiting: this line's translation is expected and the song is still translating.
export function pairParts(text: string, translation: string | null, awaiting: boolean): PairParts {
  if (text.trim() === "") return { caption: null, main: "♪" };
  if (translation !== null && !collapseEnglish(translation, text)) {
    return { caption: text, main: translation };
  }
  if (translation === null && awaiting) return { caption: text, main: null };
  return { caption: null, main: text };
}
