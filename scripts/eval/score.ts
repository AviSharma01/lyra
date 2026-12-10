import { type LyricLine } from "../../src/lyrics/parseLrc";
import {
  parseNumberedResponse,
  type SongTranslation,
} from "../../src/lyrics/translate";
import {
  checkChunk,
  planTranslation,
  similarity,
  type PlanItem,
  type TranslationPlan,
} from "../../src/lyrics/translatePlan";

export interface Call {
  user: string;
  response: string;
  thinking: string;
  seconds: number;
  error?: string;
}

export interface SongRun {
  key: string;
  label: string;
  lines: LyricLine[];
  calls: Call[];
  result: SongTranslation;
  seconds: number;
}

export interface ModelRun {
  model: string;
  loadSeconds: number;
  songs: SongRun[];
}

export type Outcome = "ok" | "english" | "unchanged" | "shifted" | "missing";

export interface ItemResult {
  item: PlanItem;
  occurrences: number;
  final: string | null;
  outcomes: Outcome[];
  fromRetry: boolean;
}

// An accepted answer that resembles a neighbouring line: what a lower shift threshold would catch.
export interface ScanRow {
  original: string;
  answer: string;
  neighbour: string;
  score: number;
}

export interface SongAnalysis {
  items: ItemResult[];
  englishNotSent: number;
  firstAsked: number;
  firstReturned: number;
  translateFirst: number;
  unchanged: number;
  shifted: number;
  retries: number;
  untranslated: number;
  thinkingLeaks: number;
  errors: number;
  scan: ScanRow[];
}

export const SCAN_THRESHOLDS = [0.5, 0.6, 0.7] as const;

export interface ModelSummary {
  model: string;
  songs: number;
  firstAsked: number;
  firstReturned: number;
  translateFirst: number;
  unchanged: number;
  shifted: number;
  retries: number;
  untranslated: number;
  cacheable: number;
  failed: number;
  thinkingLeaks: number;
  errors: number;
  medianSeconds: number;
  totalSeconds: number;
  loadSeconds: number;
  scanCounts: number[];
}

export interface Gate {
  pass: boolean;
  reasons: string[];
}

export interface ModelEval {
  model: string;
  songs: { run: SongRun; analysis: SongAnalysis }[];
  summary: ModelSummary;
  gate: Gate;
}

export const BASELINE = "qwen2.5:7b";
const MIN_RETURNED = 0.95;
const MAX_UNCHANGED = 0.1;
const MAX_SLOWDOWN = 2;
const MIN_SHIFT_ALLOWANCE = 2;

// Mirrors buildPrompt: the numbered lines follow this header; the retry hint has no marker.
const NUMBERED_HEADER = "Translate only these numbered lines:\n";

export function sentIds(user: string): number[] {
  const at = user.lastIndexOf(NUMBERED_HEADER);
  if (at === -1) return [];
  return [...parseNumberedResponse(user.slice(at + NUMBERED_HEADER.length)).keys()];
}

// Runs the pipeline's own check on one answer, so outcomes mean exactly what the app means.
export function outcomeOf(
  item: PlanItem,
  parsed: Map<number, string>,
  plan: TranslationPlan,
): Outcome {
  if (!parsed.has(item.id)) return "missing";
  const check = checkChunk([item], parsed, plan);
  if (check.translations.has(item.id)) return "ok";
  if (check.shifted > 0) return "shifted";
  return check.failed.length > 0 ? "unchanged" : "english";
}

function bestNeighbour(original: string, answer: string, neighbours: string[]): ScanRow | null {
  let best: ScanRow | null = null;
  for (const neighbour of neighbours) {
    const score = similarity(answer, neighbour);
    if (!best || score > best.score) best = { original, answer, neighbour, score };
  }
  return best;
}

export function analyzeSong(run: SongRun): SongAnalysis {
  const plan = planTranslation(run.lines);
  const byId = new Map(plan.items.map((item) => [item.id, item]));
  const outcomes = new Map<number, Outcome[]>();
  const lastOk = new Map<number, { answer: string; retry: boolean }>();
  const seen = new Set<number>();
  const scan: ScanRow[] = [];
  let firstAsked = 0;
  let firstReturned = 0;
  let translateFirst = 0;
  let unchanged = 0;
  let shifted = 0;
  let retries = 0;
  let thinkingLeaks = 0;
  let errors = 0;

  for (const call of run.calls) {
    const ids = sentIds(call.user);
    // A call that asks again for an id already sent in this song is translateChunk's retry.
    const retry = ids.some((id) => seen.has(id));
    ids.forEach((id) => seen.add(id));
    if (retry) retries++;
    if (call.error !== undefined) {
      errors++;
      continue;
    }
    if (call.thinking.trim() !== "" || call.response.includes("<think>")) thinkingLeaks++;
    const parsed = parseNumberedResponse(call.response);
    for (const id of ids) {
      const item = byId.get(id);
      if (!item) continue;
      const outcome = outcomeOf(item, parsed, plan);
      outcomes.set(id, [...(outcomes.get(id) ?? []), outcome]);
      if (!retry) {
        firstAsked++;
        if (outcome !== "missing") firstReturned++;
        if (item.cls === "translate") {
          translateFirst++;
          if (outcome === "unchanged") unchanged++;
        }
      }
      if (outcome === "shifted") shifted++;
      if (outcome === "ok") {
        const answer = parsed.get(id) ?? "";
        lastOk.set(id, { answer, retry });
        const row = bestNeighbour(item.text, answer, plan.neighbours.get(id) ?? []);
        if (row && row.score >= SCAN_THRESHOLDS[0]) scan.push(row);
      }
    }
  }

  const perLine = run.result.kind === "translated" ? run.result.perLine : [];
  const items = plan.items.map((item): ItemResult => {
    const first = plan.lineToId.indexOf(item.id);
    const final = perLine[first] ?? null;
    const ok = lastOk.get(item.id);
    return {
      item,
      occurrences: plan.lineToId.filter((id) => id === item.id).length,
      final,
      outcomes: outcomes.get(item.id) ?? [],
      fromRetry: ok !== undefined && ok.retry && ok.answer === final,
    };
  });

  return {
    items,
    englishNotSent: run.lines.filter((l, i) => l.text.trim() !== "" && plan.lineToId[i] === null)
      .length,
    firstAsked,
    firstReturned,
    translateFirst,
    unchanged,
    shifted,
    retries,
    untranslated: items.filter((r) => r.item.cls === "translate" && r.final === null).length,
    thinkingLeaks,
    errors,
    scan,
  };
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

export function summarize(
  model: string,
  loadSeconds: number,
  songs: { run: SongRun; analysis: SongAnalysis }[],
): ModelSummary {
  const total = (pick: (a: SongAnalysis) => number) => sum(songs.map((s) => pick(s.analysis)));
  // Songs that sent nothing (the English control) take no model time and would skew the median.
  const timed = songs.filter((s) => s.run.calls.length > 0).map((s) => s.run.seconds);
  const scanScores = songs.flatMap((s) => s.analysis.scan.map((r) => r.score));
  return {
    model,
    songs: songs.length,
    firstAsked: total((a) => a.firstAsked),
    firstReturned: total((a) => a.firstReturned),
    translateFirst: total((a) => a.translateFirst),
    unchanged: total((a) => a.unchanged),
    shifted: total((a) => a.shifted),
    retries: total((a) => a.retries),
    untranslated: total((a) => a.untranslated),
    cacheable: songs.filter((s) => s.run.result.kind === "translated" && s.run.result.cacheable)
      .length,
    failed: songs.filter((s) => s.run.result.kind === "failed").length,
    thinkingLeaks: total((a) => a.thinkingLeaks),
    errors: total((a) => a.errors),
    medianSeconds: median(timed),
    totalSeconds: sum(songs.map((s) => s.run.seconds)),
    loadSeconds,
    scanCounts: SCAN_THRESHOLDS.map((t) => scanScores.filter((score) => score >= t).length),
  };
}

const share = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);

export function gate(s: ModelSummary, baseline: ModelSummary | undefined): Gate {
  const reasons: string[] = [];
  const returned = s.firstAsked === 0 ? 1 : share(s.firstReturned, s.firstAsked);
  if (returned < MIN_RETURNED) reasons.push(`numbers returned ${pct(returned)} < 95%`);
  const unchanged = share(s.unchanged, s.translateFirst);
  if (unchanged > MAX_UNCHANGED) reasons.push(`unchanged ${pct(unchanged)} > 10%`);
  if (s.thinkingLeaks > 0) reasons.push(`${s.thinkingLeaks} thinking leaks`);
  if (!baseline) {
    reasons.push(`no ${BASELINE} baseline in this run`);
  } else {
    if (s.medianSeconds > baseline.medianSeconds * MAX_SLOWDOWN)
      reasons.push(`median ${s.medianSeconds.toFixed(1)} s > 2× baseline`);
    const allowed = Math.max(baseline.shifted, MIN_SHIFT_ALLOWANCE);
    if (s.shifted > allowed) reasons.push(`shift flags ${s.shifted} > ${allowed}`);
  }
  return { pass: reasons.length === 0, reasons };
}

export const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function evaluate(runs: ModelRun[]): ModelEval[] {
  const analysed = runs.map((run) => {
    const songs = run.songs.map((song) => ({ run: song, analysis: analyzeSong(song) }));
    return { model: run.model, songs, summary: summarize(run.model, run.loadSeconds, songs) };
  });
  const baseline = analysed.find((m) => m.model === BASELINE)?.summary;
  return analysed.map((m) => ({ ...m, gate: gate(m.summary, baseline) }));
}
