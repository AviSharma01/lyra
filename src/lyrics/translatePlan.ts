import { type LyricLine } from "./parseLrc";
import {
  classifyLine,
  hasCollisionWord,
  hasUnknownRun,
  isMostlyEnglish,
  lineTokens,
  type LineClass,
} from "./lineClass";

export interface PlanItem {
  id: number;
  text: string;
  cls: Exclude<LineClass, "skip">;
}

export interface TranslationPlan {
  // One per distinct line to send; ids are 1..N in order of first appearance.
  items: PlanItem[];
  // Per song line; null for blank and skipped lines, which render original-only.
  lineToId: (number | null)[];
  // Every non-blank line in order, English included, unnumbered.
  context: string;
  // Source text of the lines just before and after each occurrence, for the shift check.
  neighbours: Map<number, string[]>;
  // Passed the FOREIGN_SONG_SHARE rule; checkChunk is then stricter about unchanged answers.
  foreign: boolean;
}

// At this share of "translate" lines the song counts as foreign.
const FOREIGN_SONG_SHARE = 0.25;
const CHUNK_TARGET = 12;
const NEAR_IDENTICAL = 0.8;
// Lower than NEAR_IDENTICAL because a drifted answer is often a paraphrase of the neighbour,
// not a copy: the Phase 12b eval found real shifts at 0.56-0.75 and no false alarms above 0.5.
const SHIFT_SIMILARITY = 0.5;

const dedupeKey = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

// In a foreign song a line made only of collision words ("Sun mere hum sang") is probably
// romanized, so it is sent, and a long English line hiding a romanized run is translated. In an
// English song short English lines are just English, and sending them only risks a rephrase
// that shows the line twice.
function classifySong(
  lines: LyricLine[],
  nonBlank: number[],
): { classes: LineClass[]; foreign: boolean } {
  const classes = lines.map((l) => (l.text.trim() === "" ? "skip" : classifyLine(l.text)));
  const translateCount = nonBlank.filter((i) => classes[i] === "translate").length;
  const foreign = translateCount > 0 && translateCount >= nonBlank.length * FOREIGN_SONG_SHARE;
  const adjusted = classes.map((c, i): LineClass => {
    if (!foreign) return c === "short-english" ? "skip" : c;
    if (c !== "skip") return c;
    if (hasUnknownRun(lines[i].text)) return "translate";
    return hasCollisionWord(lines[i].text) ? "short-english" : c;
  });
  return { classes: adjusted, foreign };
}

export function planTranslation(lines: LyricLine[]): TranslationPlan {
  const nonBlank = lines.flatMap((l, i) => (l.text.trim() === "" ? [] : [i]));
  const { classes, foreign } = classifySong(lines, nonBlank);

  const items: PlanItem[] = [];
  const idByKey = new Map<string, number>();
  const lineToId = lines.map((line, i) => {
    const cls = classes[i];
    if (cls === "skip") return null;
    const key = dedupeKey(line.text);
    let id = idByKey.get(key);
    if (id === undefined) {
      id = items.length + 1;
      idByKey.set(key, id);
      items.push({ id, text: line.text.trim(), cls });
    }
    return id;
  });

  const neighbours = new Map<number, string[]>();
  nonBlank.forEach((lineIdx, p) => {
    const id = lineToId[lineIdx];
    if (id === null) return;
    for (const other of [nonBlank[p - 1], nonBlank[p + 1]]) {
      if (other === undefined || lineToId[other] === id) continue;
      neighbours.set(id, [...(neighbours.get(id) ?? []), lines[other].text]);
    }
  });

  const context = nonBlank.map((i) => lines[i].text.trim()).join("\n");
  return { items, lineToId, context, neighbours, foreign };
}

export function expandTranslations(
  plan: TranslationPlan,
  translations: Map<number, string>,
): (string | null)[] {
  return plan.lineToId.map((id) => (id === null ? null : (translations.get(id) ?? null)));
}

// Lines that will get a translation of their own: "translate" lines in a foreign song. A view
// holds their place with a placeholder so nothing jumps when the translation lands.
export function expectedTranslations(lines: LyricLine[]): boolean[] {
  const plan = planTranslation(lines);
  return plan.lineToId.map(
    (id) => plan.foreign && id !== null && plan.items[id - 1].cls === "translate",
  );
}

// Evenly sized chunks near the target, so a 13-line song is 7 + 6 rather than 12 + 1.
export function chunkItems<T>(items: T[]): T[][] {
  const count = Math.ceil(items.length / CHUNK_TARGET);
  const size = Math.ceil(items.length / count);
  return Array.from({ length: count }, (_, i) => items.slice(i * size, (i + 1) * size));
}

// Jaccard overlap of word sets; script-agnostic, so it also spots an echoed Hangul line.
export function similarity(a: string, b: string): number {
  const ta = new Set(lineTokens(a));
  const tb = new Set(lineTokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return common / (ta.size + tb.size - common);
}

export interface ChunkCheck {
  translations: Map<number, string>;
  // Missing, unchanged or shifted; each gets at most one retry.
  failed: number[];
  shifted: number;
}

export function checkChunk(
  items: PlanItem[],
  parsed: Map<number, string>,
  plan: TranslationPlan,
): ChunkCheck {
  const translations = new Map<number, string>();
  const failed: number[] = [];
  let shifted = 0;
  for (const item of items) {
    const answer = parsed.get(item.id);
    if (answer === undefined) {
      failed.push(item.id);
      continue;
    }
    if (similarity(answer, item.text) >= NEAR_IDENTICAL) {
      // A line coming back unchanged is the model confirming it's English, so it shows once:
      // short all-English lines, and sent lines that are mostly English words anyway, unless a
      // foreign song's line holds a romanized run. Anything else unchanged is untranslated.
      const english = isMostlyEnglish(item.text) && !(plan.foreign && hasUnknownRun(item.text));
      if (item.cls === "translate" && !english) failed.push(item.id);
      continue;
    }
    // Typical drift: the answer is a neighbouring line, often the English one, verbatim.
    if (
      (plan.neighbours.get(item.id) ?? []).some((n) => similarity(answer, n) >= SHIFT_SIMILARITY)
    ) {
      failed.push(item.id);
      shifted++;
      continue;
    }
    translations.set(item.id, answer);
  }
  return { translations, failed, shifted };
}
