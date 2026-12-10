import { type LyricLine } from "./parseLrc";
import {
  checkChunk,
  chunkItems,
  expandTranslations,
  planTranslation,
  type ChunkCheck,
  type PlanItem,
  type TranslationPlan,
} from "./translatePlan";

export type TranslationResult =
  { kind: "translated"; perLine: (string | null)[] } | { kind: "failed" };

// cacheable: every chunk finished and few enough lines ended untranslated.
export type SongTranslation =
  { kind: "translated"; perLine: (string | null)[]; cacheable: boolean } | { kind: "failed" };

// Pure: parse the model's response into a Map from 1-based subset line number to translation.
// [[N]] markers are the transport; any line without one is ignored (preamble / commentary).
// Out-of-order numbers: fine — keyed by number, not position.
// Duplicate numbers: first wins.
// Empty text after marker: skipped — renders original-only, same as missing.
export function parseNumberedResponse(content: string): Map<number, string> {
  const MARKER = /^\[\[(\d+)\]\]\s*(.*)/;
  const map = new Map<number, string>();
  for (const raw of content.split("\n")) {
    const m = raw.trim().match(MARKER);
    if (!m) continue;
    const num = parseInt(m[1], 10);
    // Strip any leading [[N]] prefixes the model echoed back (can be doubled or tripled).
    let text = m[2].trim();
    while (/^\[\[\d+\]\]/.test(text)) {
      text = text.replace(/^\[\[\d+\]\]\s*/, "").trim();
    }
    if (text === "") continue;
    if (!map.has(num)) map.set(num, text);
  }
  return map;
}

const OLLAMA_URL = "http://localhost:11434/api/chat";
const OLLAMA_MODEL = "gemma4:12b";
// Clearly English lines are never numbered. The exact-reproduction rule is for the short
// all-English lines that are still sent: an unchanged answer is how checkChunk recognizes
// them as English, so they render once. A rephrase ("wanna" → "want to") would show twice.
const PROMPT =
  "Translate song lyrics to natural English.\n\n" +
  "You get the full lyrics for context, then some numbered lines. Translate ONLY the " +
  "numbered lines. Each starts with a [[N]] marker; return that marker with its translation " +
  "on the same line.\n" +
  "Use the whole song as context. Give the meaning a listener would understand, preferring " +
  "natural intended sense over literal word-for-word, and keep the tone.\n\n" +
  "Follow these rules for each numbered line:\n" +
  "- Romanized text (another language written in Latin letters, such as Korean, Hindi or Japanese) is NOT English; translate it.\n" +
  "- If a line MIXES English with another language, translate the whole line into one natural English line.\n" +
  '- Only if a line is ENTIRELY in English, reproduce it EXACTLY, character for character: no rephrasing, no expanding contractions ("wanna" stays "wanna"), no added or removed words.\n\n' +
  "Format each output line as: [[N]] <translation>\n" +
  "Use the exact same [[N]] marker as the input line. One output line per numbered line, same order.\n" +
  "No merging, splitting, reordering, or combining lines.\n" +
  "No preamble, no commentary, no extra lines.";

// Appended on retry only — stronger format reminder to recover from ignored [[N]] markers.
const RETRY_HINT =
  "\n\nReturn ONLY lines of the form [[N]] translation, nothing else. No preamble.";

// A shift in two or more lines means the chunk drifted; fewer is retried line by line.
const SHIFTED_CHUNK = 2;
// Share of sent lines that may end untranslated and still be cached.
const MAX_FAILED_SHARE = 0.1;

export interface ModelPrompt {
  system: string;
  user: string;
}

export type CallModel = (prompt: ModelPrompt, signal?: AbortSignal) => Promise<string>;

// The context comes first and is identical in every chunk call, so Ollama reuses the
// prompt prefix; only the numbered lines differ.
export function buildPrompt(plan: TranslationPlan, items: PlanItem[], hint = ""): ModelPrompt {
  const numbered = items.map((item) => `[[${item.id}]] ${item.text}`).join("\n");
  return {
    system: PROMPT,
    user:
      `Full lyrics, for context only:\n${plan.context}\n\n` +
      `Translate only these numbered lines:\n${numbered}${hint}`,
  };
}

interface OllamaChatResponse {
  message: { content: string };
}

// Dynamic import keeps @tauri-apps/plugin-http out of module-level scope so the Node-env
// test suite can import the pure functions above without a Tauri runtime present.
async function ollamaChat({ system, user }: ModelPrompt, signal?: AbortSignal): Promise<string> {
  const { fetch } = await import("@tauri-apps/plugin-http");
  const res = await fetch(OLLAMA_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      stream: false,
      // Gemma 4 can think; reasoning only adds latency here and must not reach the parser.
      think: false,
    }),
    signal,
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}`);
  const data = (await res.json()) as OllamaChatResponse;
  return data.message.content;
}

// One call, then at most one retry: the whole chunk if it drifted, else just the failed lines.
async function translateChunk(
  chunk: PlanItem[],
  plan: TranslationPlan,
  callModel: CallModel,
  signal?: AbortSignal,
): Promise<{ translations: Map<number, string>; failed: number }> {
  const ask = async (items: PlanItem[], hint = "") =>
    checkChunk(
      items,
      parseNumberedResponse(await callModel(buildPrompt(plan, items, hint), signal)),
      plan,
    );

  const first = await ask(chunk);
  if (first.failed.length === 0) return { translations: first.translations, failed: 0 };

  const wholeChunk = first.shifted >= SHIFTED_CHUNK;
  let retry: ChunkCheck;
  try {
    retry = await ask(
      wholeChunk ? chunk : chunk.filter((item) => first.failed.includes(item.id)),
      RETRY_HINT,
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    // The first answers already passed their checks; only the retried lines are lost.
    return { translations: first.translations, failed: first.failed.length };
  }
  if (wholeChunk) return { translations: retry.translations, failed: retry.failed.length };
  return {
    translations: new Map([...first.translations, ...retry.translations]),
    failed: retry.failed.length,
  };
}

export async function translateSong(
  lines: LyricLine[],
  options: {
    signal?: AbortSignal;
    onChunk?: (perLine: (string | null)[]) => void;
    callModel?: CallModel;
  } = {},
): Promise<SongTranslation> {
  const { signal, onChunk, callModel = ollamaChat } = options;
  const plan = planTranslation(lines);
  const done = new Map<number, string>();
  let failed = 0;

  for (const [i, chunk] of chunkItems(plan.items).entries()) {
    let result: Awaited<ReturnType<typeof translateChunk>>;
    try {
      result = await translateChunk(chunk, plan, callModel, signal);
    } catch {
      // Ollama down (or aborted) before anything came back: degrade to original-only.
      if (i === 0) return { kind: "failed" };
      return { kind: "translated", perLine: expandTranslations(plan, done), cacheable: false };
    }
    result.translations.forEach((text, id) => done.set(id, text));
    failed += result.failed;
    onChunk?.(expandTranslations(plan, done));
  }

  const allowed = Math.max(1, Math.floor(plan.items.length * MAX_FAILED_SHARE));
  return {
    kind: "translated",
    perLine: expandTranslations(plan, done),
    cacheable: failed <= allowed,
  };
}
