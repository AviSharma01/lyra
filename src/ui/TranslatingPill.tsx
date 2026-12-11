import { lyraCommands } from "../lyraCommands";
import { useLyraState } from "../useLyraState";
import "./TranslatingPill.css";

// "Translating…" while a translation runs; "Translations off" when Ollama didn't answer, which
// retries on click. Re-translating keeps the status "failed", hence the retranslating check.
export function TranslatingPill() {
  const { lyrics, translation, retranslating } = useLyraState();
  const failed = translation.status === "failed";

  if (translation.status === "translating" || (failed && retranslating)) {
    return <span className="pill pill--busy">Translating…</span>;
  }
  if (failed && lyrics.status === "ready") {
    return (
      <button
        type="button"
        className="pill pill--off"
        title="Start Ollama to translate"
        onClick={lyraCommands.retryTranslation}
      >
        Translations off
      </button>
    );
  }
  return null;
}
