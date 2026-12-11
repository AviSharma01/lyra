import { describe, it, expect } from "vitest";
import {
  checkChunk,
  chunkItems,
  expandTranslations,
  expectedTranslations,
  planTranslation,
  similarity,
} from "./translatePlan";
import { type LyricLine } from "./parseLrc";

function lines(...texts: string[]): LyricLine[] {
  return texts.map((text, i) => ({ timeMs: i * 1000, text }));
}

describe("planTranslation: dedupe", () => {
  it("a repeated chorus line gets one id and shares its translation", () => {
    const plan = planTranslation(
      lines("saranghae neol", "geudae nae mam", "saranghae neol", "saranghae neol"),
    );
    expect(plan.items.map((i) => i.text)).toEqual(["saranghae neol", "geudae nae mam"]);
    expect(plan.lineToId).toEqual([1, 2, 1, 1]);
    const perLine = expandTranslations(
      plan,
      new Map([
        [1, "T:love"],
        [2, "T:heart"],
      ]),
    );
    expect(perLine).toEqual(["T:love", "T:heart", "T:love", "T:love"]);
  });

  it("case and whitespace variants share an id", () => {
    const plan = planTranslation(lines("Saranghae  neol", "saranghae neol "));
    expect(plan.items).toHaveLength(1);
    expect(plan.lineToId).toEqual([1, 1]);
  });

  it("blank and clearly English lines are not sent and expand to null", () => {
    const plan = planTranslation(lines("", "geudae nae mam", "I wanna stay with you tonight", "♪"));
    expect(plan.items.map((i) => i.text)).toEqual(["geudae nae mam"]);
    expect(plan.lineToId).toEqual([null, 1, null, null]);
    expect(expandTranslations(plan, new Map([[1, "T:1"]]))).toEqual([null, "T:1", null, null]);
  });

  it("a translation missing for an id expands to null", () => {
    const plan = planTranslation(lines("geudae nae mam", "nunmuri nalyeo"));
    expect(expandTranslations(plan, new Map([[2, "T:2"]]))).toEqual([null, "T:2"]);
  });

  it("context holds every non-blank line in order, English included", () => {
    const plan = planTranslation(lines("geudae nae mam", "", "I wanna stay with you tonight"));
    expect(plan.context).toBe("geudae nae mam\nI wanna stay with you tonight");
  });

  it("an all-English song sends nothing", () => {
    const plan = planTranslation(lines("I wanna stay with you tonight", "Hold on", "oh oh oh"));
    expect(plan.items).toEqual([]);
  });
});

describe("planTranslation: foreign-song adjustments", () => {
  // Invented Hindi-style song: well over 25% of lines are "translate".
  const foreign = [
    "tum hi ho meri jaan",
    "dil mera tera hua",
    "Sun mere hum sang",
    "kab se tera intezaar",
  ];
  // Invented English song: no "translate" lines at all.
  const english = [
    "I walk the empty road alone",
    "Sun mere hum sang",
    "Hold on",
    "The night is cold and long",
  ];

  it("a collision-only line is sent as short-english in a foreign song", () => {
    const plan = planTranslation(lines(...foreign));
    expect(plan.items.find((i) => i.text === "Sun mere hum sang")?.cls).toBe("short-english");
  });

  it("the same line is skipped in an English song", () => {
    const plan = planTranslation(lines(...english));
    expect(plan.lineToId[1]).toBeNull();
  });

  it("short-english lines are sent in a foreign song", () => {
    const plan = planTranslation(lines(...foreign, "Hold on"));
    expect(plan.items.find((i) => i.text === "Hold on")?.cls).toBe("short-english");
  });

  it("short-english lines are skipped in an English song", () => {
    const plan = planTranslation(lines(...english));
    expect(plan.lineToId[2]).toBeNull();
  });

  // 18 of 20 words known, so classifyLine alone skips it.
  const longMixed =
    "bami gipeo and I keep on dancing with you under the city lights until the morning comes for us again";

  it("a long English line with a romanized run is sent as translate in a foreign song", () => {
    const plan = planTranslation(lines(...foreign, longMixed));
    expect(plan.items.find((i) => i.text === longMixed)?.cls).toBe("translate");
  });

  it("the same long line is skipped in an English song", () => {
    const plan = planTranslation(lines(...english, longMixed));
    expect(plan.lineToId[4]).toBeNull();
  });
});

describe("chunkItems", () => {
  const sizes = (n: number) =>
    chunkItems(Array.from({ length: n }, (_, i) => i)).map((c) => c.length);

  it("splits evenly near 12 per chunk", () => {
    expect(sizes(0)).toEqual([]);
    expect(sizes(1)).toEqual([1]);
    expect(sizes(12)).toEqual([12]);
    expect(sizes(13)).toEqual([7, 6]);
    expect(sizes(25)).toEqual([9, 9, 7]);
    expect(sizes(40)).toEqual([10, 10, 10, 10]);
  });

  it("keeps order, so chunk 2 carries the following global ids", () => {
    const plan = planTranslation(
      lines(...Array.from({ length: 13 }, (_, i) => `geudae nae mam ${"ga".repeat(i + 1)}`)),
    );
    const chunks = chunkItems(plan.items);
    expect(chunks[1].map((i) => i.id)).toEqual([8, 9, 10, 11, 12, 13]);
  });
});

describe("similarity", () => {
  it("is 1 for an echo, ignoring case and punctuation", () => {
    expect(similarity("Saranghae, neol!", "saranghae neol")).toBe(1);
    expect(similarity("너를 기다려", "너를 기다려")).toBe(1);
  });

  it("is 0 for unrelated text", () => {
    expect(similarity("I love you", "saranghae")).toBe(0);
  });
});

describe("checkChunk", () => {
  // Romanized lines with an English line in the middle, the classic drift setup.
  const plan = planTranslation(
    lines(
      "geudae nae mam",
      "nunmuri nalyeo",
      "I keep waiting for the rain",
      "byeori bitnaneun bam",
      "harui kkeut",
    ),
  );
  const ids = (texts: string[]) => texts.map((t) => plan.items.find((i) => i.text === t)!.id);

  it("accepts good answers", () => {
    const r = checkChunk(
      plan.items,
      new Map([
        [1, "T:1"],
        [2, "T:2"],
        [3, "T:3"],
        [4, "T:4"],
      ]),
      plan,
    );
    expect(r.failed).toEqual([]);
    expect(r.translations.size).toBe(4);
  });

  it("reports a missing id", () => {
    const r = checkChunk(
      plan.items,
      new Map([
        [1, "T:1"],
        [3, "T:3"],
        [4, "T:4"],
      ]),
      plan,
    );
    expect(r.failed).toEqual([2]);
    expect(r.translations.has(2)).toBe(false);
  });

  it("reports a romanized line returned unchanged", () => {
    const r = checkChunk(
      plan.items,
      new Map([
        [1, "Geudae nae mam."],
        [2, "T:2"],
        [3, "T:3"],
        [4, "T:4"],
      ]),
      plan,
    );
    expect(r.failed).toEqual([1]);
  });

  it("accepts an unchanged short-english line as English, not a failure", () => {
    const p = planTranslation(lines("tum hi ho meri jaan", "Hold on"));
    const [shortId] = p.items.filter((i) => i.cls === "short-english").map((i) => i.id);
    const r = checkChunk(
      p.items,
      new Map([
        [1, "T:1"],
        [shortId, "Hold on"],
      ]),
      p,
    );
    expect(r.failed).toEqual([]);
    expect(r.translations.has(shortId)).toBe(false);
  });

  it("flags an answer that is the neighbouring English line as shifted", () => {
    const [beforeEnglish] = ids(["nunmuri nalyeo"]);
    const r = checkChunk(
      plan.items,
      new Map([
        [1, "T:1"],
        [beforeEnglish, "I keep waiting for the rain"],
        [3, "T:3"],
        [4, "T:4"],
      ]),
      plan,
    );
    expect(r.failed).toEqual([beforeEnglish]);
    expect(r.shifted).toBe(1);
  });

  it("accepts an unchanged mostly-English line that was sent as English, not a failure", () => {
    const english = "Rolling down the highway, feeling alive (skrrt)";
    const p = planTranslation(lines("geudae nae mam", english));
    const item = p.items.find((i) => i.text === english)!;
    expect(item.cls).toBe("translate");
    const r = checkChunk(
      p.items,
      new Map([
        [1, "T:1"],
        [item.id, english],
      ]),
      p,
    );
    expect(r.failed).toEqual([]);
    expect(r.translations.has(item.id)).toBe(false);
  });

  it("still fails an unchanged romanized line whose known words are collision words", () => {
    const p = planTranslation(lines("geudae nae mam", "Main tera hero"));
    const item = p.items.find((i) => i.text === "Main tera hero")!;
    expect(item.cls).toBe("translate");
    const r = checkChunk(
      p.items,
      new Map([
        [1, "T:1"],
        [item.id, "Main tera hero"],
      ]),
      p,
    );
    expect(r.failed).toEqual([item.id]);
  });

  const mixed = "bami gipeo, I just wanna dance with you tonight";

  it("fails an unchanged line with a romanized run in a foreign song", () => {
    const p = planTranslation(lines("geudae nae mam", mixed));
    const item = p.items.find((i) => i.text === mixed)!;
    const r = checkChunk(
      p.items,
      new Map([
        [1, "T:1"],
        [item.id, mixed],
      ]),
      p,
    );
    expect(r.failed).toEqual([item.id]);
  });

  it("accepts the same unchanged line in an English song", () => {
    const p = planTranslation(
      lines(
        "I walk the empty road alone",
        mixed,
        "The night is cold and long",
        "I keep waiting for the rain",
        "We were running through the summer rain",
      ),
    );
    const item = p.items.find((i) => i.text === mixed)!;
    expect(item.cls).toBe("translate");
    const r = checkChunk(p.items, new Map([[item.id, mixed]]), p);
    expect(r.failed).toEqual([]);
    expect(r.translations.has(item.id)).toBe(false);
  });

  it("flags a paraphrase of the neighbouring English line as shifted", () => {
    const [beforeEnglish] = ids(["nunmuri nalyeo"]);
    const paraphrase = "I keep waiting for you";
    const score = similarity(paraphrase, "I keep waiting for the rain");
    expect(score).toBeGreaterThan(0.5);
    expect(score).toBeLessThan(0.8);
    const r = checkChunk(
      plan.items,
      new Map([
        [1, "T:1"],
        [beforeEnglish, paraphrase],
        [3, "T:3"],
        [4, "T:4"],
      ]),
      plan,
    );
    expect(r.failed).toEqual([beforeEnglish]);
    expect(r.shifted).toBe(1);
  });

  it("ignores ids that were not requested", () => {
    const r = checkChunk(
      plan.items.slice(0, 1),
      new Map([
        [1, "T:1"],
        [99, "hallucinated"],
      ]),
      plan,
    );
    expect([...r.translations.keys()]).toEqual([1]);
  });
});

describe("expectedTranslations", () => {
  it("marks the translate lines of a foreign song, not blanks or English", () => {
    expect(
      expectedTranslations(lines("saranghae neol", "", "geudae nae mam", "I love you so much")),
    ).toEqual([true, false, true, false]);
  });

  it("is all false in an English song, even for a stray foreign line", () => {
    expect(
      expectedTranslations(
        lines(
          "I walk the line tonight",
          "you know I need you here",
          "under the city lights",
          "saranghae neol",
          "hold me close and never let go",
        ),
      ),
    ).toEqual([false, false, false, false, false]);
  });
});
