import { describe, it, expect } from "vitest";
import { type LyricLine } from "../../src/lyrics/parseLrc";
import { buildPrompt, translateSong } from "../../src/lyrics/translate";
import { planTranslation, type TranslationPlan } from "../../src/lyrics/translatePlan";
import {
  analyzeSong,
  gate,
  median,
  outcomeOf,
  sentIds,
  type Call,
  type ModelSummary,
  type SongRun,
} from "./score";

function lines(...texts: string[]): LyricLine[] {
  return texts.map((text, i) => ({ timeMs: i * 1000, text }));
}

// Runs the real pipeline against scripted responses, recording calls the way run.ts does.
async function scriptedRun(
  lyrics: LyricLine[],
  responses: string[],
  thinking = "",
): Promise<SongRun> {
  const calls: Call[] = [];
  let n = 0;
  const result = await translateSong(lyrics, {
    callModel: async (prompt) => {
      const response = responses[n++] ?? "";
      calls.push({ user: prompt.user, response, thinking, seconds: 1 });
      return response;
    },
  });
  return { key: "song|artist", label: "", lines: lyrics, calls, result, seconds: calls.length };
}

describe("sentIds", () => {
  it("reads the numbered lines only, not the context or the retry hint", () => {
    const plan = planTranslation(lines("neoreul bogo sipeo", "nae maeumi apa"));
    const user = buildPrompt(
      plan,
      plan.items,
      "\n\nReturn ONLY lines of the form [[N]] translation.",
    ).user;
    expect(sentIds(user)).toEqual([1, 2]);
  });
});

describe("outcomeOf", () => {
  const plan: TranslationPlan = {
    items: [
      { id: 1, text: "neoreul bogo sipeo", cls: "translate" },
      { id: 2, text: "hold me", cls: "short-english" },
    ],
    lineToId: [1, null, 2],
    context: "",
    neighbours: new Map([[1, ["I can't stop thinking about you every night"]]]),
    foreign: true,
  };
  const [korean, english] = plan.items;
  const ask = (id: number, answer: string) => new Map([[id, answer]]);

  it("classifies answers the way the pipeline's check does", () => {
    expect(outcomeOf(korean, new Map(), plan)).toBe("missing");
    expect(outcomeOf(korean, ask(1, "I miss you"), plan)).toBe("ok");
    expect(outcomeOf(korean, ask(1, "neoreul bogo sipeo"), plan)).toBe("unchanged");
    expect(outcomeOf(korean, ask(1, "I can't stop thinking about you every night"), plan)).toBe(
      "shifted",
    );
    expect(outcomeOf(english, ask(2, "hold me"), plan)).toBe("english");
  });
});

describe("analyzeSong", () => {
  const song = lines(
    "neoreul bogo sipeo",
    "I can't stop thinking about you every night",
    "neoreul bogo sipeo",
    "nae maeumi apa",
  );

  it("counts first-attempt numbers, shifts, retries, and marks answers that came from the retry", async () => {
    const run = await scriptedRun(song, [
      "[[1]] I can't stop thinking about you every night",
      "[[1]] I miss you\n[[2]] My heart hurts",
    ]);
    const a = analyzeSong(run);
    expect(a.firstAsked).toBe(2);
    expect(a.firstReturned).toBe(1);
    expect(a.translateFirst).toBe(2);
    expect(a.shifted).toBe(1);
    expect(a.retries).toBe(1);
    expect(a.untranslated).toBe(0);
    expect(a.englishNotSent).toBe(1);
    expect(a.items.map((r) => [r.final, r.fromRetry, r.occurrences])).toEqual([
      ["I miss you", true, 2],
      ["My heart hurts", true, 1],
    ]);
  });

  it("counts a non-English line returned unchanged, and leaves it untranslated", async () => {
    const run = await scriptedRun(song, [
      "[[1]] neoreul bogo sipeo\n[[2]] My heart hurts",
      "[[1]] neoreul bogo sipeo",
    ]);
    const a = analyzeSong(run);
    expect(a.unchanged).toBe(1);
    expect(a.untranslated).toBe(1);
    expect(a.items[0].outcomes).toEqual(["unchanged", "unchanged"]);
  });

  it("counts a paraphrase of a neighbour as a shift, so the scan lists nothing", async () => {
    const run = await scriptedRun(song, [
      "[[1]] I can't stop thinking about you\n[[2]] My heart hurts",
      "[[1]] I miss you",
    ]);
    const a = analyzeSong(run);
    expect(a.shifted).toBe(1);
    expect(a.scan).toEqual([]);
  });

  it("counts thinking leaks", async () => {
    const run = await scriptedRun(song, ["[[1]] I miss you\n[[2]] My heart hurts"], "hmm");
    expect(analyzeSong(run).thinkingLeaks).toBe(1);
  });

  it("an all-English song makes no calls", async () => {
    const run = await scriptedRun(
      lines("I walk along the river every night", "Waiting for the morning light to come"),
      [],
    );
    const a = analyzeSong(run);
    expect(run.calls).toHaveLength(0);
    expect(a.firstAsked).toBe(0);
    expect(a.englishNotSent).toBe(2);
  });
});

describe("median", () => {
  it("handles odd, even and empty lists", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});

describe("gate", () => {
  const summary = (overrides: Partial<ModelSummary>): ModelSummary => ({
    model: "m",
    songs: 12,
    firstAsked: 100,
    firstReturned: 100,
    translateFirst: 100,
    unchanged: 0,
    shifted: 0,
    retries: 0,
    untranslated: 0,
    cacheable: 12,
    failed: 0,
    thinkingLeaks: 0,
    errors: 0,
    medianSeconds: 10,
    totalSeconds: 100,
    loadSeconds: 2,
    scanCounts: [0, 0, 0],
    ...overrides,
  });
  const baseline = summary({ model: "qwen2.5:7b" });

  it("passes a model within every limit", () => {
    expect(
      gate(summary({ firstReturned: 95, unchanged: 10, medianSeconds: 20 }), baseline),
    ).toEqual({
      pass: true,
      reasons: [],
    });
  });

  it("fails on too few numbers, too many unchanged, leaks, or slowness", () => {
    const g = gate(
      summary({ firstReturned: 94, unchanged: 11, thinkingLeaks: 1, medianSeconds: 21 }),
      baseline,
    );
    expect(g.pass).toBe(false);
    expect(g.reasons).toHaveLength(4);
  });

  it("allows shift flags up to max(baseline, 2)", () => {
    expect(gate(summary({ shifted: 2 }), baseline).pass).toBe(true);
    expect(gate(summary({ shifted: 3 }), baseline).pass).toBe(false);
    expect(gate(summary({ shifted: 5 }), summary({ shifted: 5 })).pass).toBe(true);
  });

  it("cannot pass without the baseline in the run", () => {
    expect(gate(summary({}), undefined).pass).toBe(false);
  });
});
