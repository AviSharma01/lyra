import { describe, it, expect } from "vitest";
import { classifyLine, hasCollisionWord, hasUnknownRun, isMostlyEnglish } from "./lineClass";

describe("classifyLine: clearly English is skipped", () => {
  it.each([
    "I wanna dance with you tonight",
    "Don't you know I'm leaving",
    "Don’t you know I’m leaving", // curly apostrophes
    "We were running through the summer rain!",
    "Oh baby, I just wanna hold you",
    "Dancin' slowly in the kitchen",
    "She cried and cried",
  ])("%s", (line) => {
    expect(classifyLine(line)).toBe("skip");
  });
});

describe("classifyLine: romanized and other Latin-script languages are translated", () => {
  it.each([
    "saranghae neol bogo sipeo",
    "tum hi ho meri jaan",
    "main hoon na yahan",
    "no me digas nada",
    "tu es mon amour",
  ])("%s", (line) => {
    expect(classifyLine(line)).toBe("translate");
  });
});

describe("classifyLine: non-Latin scripts are translated", () => {
  it.each([
    "너를 기다리고 있어",
    "오늘 밤에도 Lonely night", // mixed: any non-Latin letter means translate
    "तुम ही हो",
    "君の名前を呼ぶ",
    "Я тебя люблю",
  ])("%s", (line) => {
    expect(classifyLine(line)).toBe("translate");
  });
});

describe("classifyLine: short lines", () => {
  it("vocables only are skipped", () => {
    expect(classifyLine("na na na")).toBe("skip");
    expect(classifyLine("oh")).toBe("skip");
    expect(classifyLine("Ooooh, yeahhh")).toBe("skip");
  });

  it("lines without letters are skipped", () => {
    expect(classifyLine("♪")).toBe("skip");
    expect(classifyLine("...")).toBe("skip");
  });

  it("short all-English lines are short-english, not skipped", () => {
    expect(classifyLine("Hold on")).toBe("short-english");
    expect(classifyLine("Baby")).toBe("short-english");
  });

  it("short romanized lines are translated", () => {
    expect(classifyLine("saranghae")).toBe("translate");
  });
});

describe("classifyLine: two-letter words", () => {
  it("count as English only from the allowlist", () => {
    // "ho" and "tu" collide with romanized words, so they are unknown.
    expect(classifyLine("hey ho let us go")).toBe("translate");
    expect(classifyLine("tu me and you")).toBe("translate");
    expect(classifyLine("if it is up to me")).toBe("skip");
  });
});

describe("hasCollisionWord", () => {
  it("finds romanization collision words", () => {
    expect(hasCollisionWord("Sun mere hum sang")).toBe(true);
    expect(hasCollisionWord("I walk alone tonight")).toBe(false);
  });
});

describe("isMostlyEnglish", () => {
  it.each([
    "Rolling down the highway, feeling alive (skrrt)",
    "One glance and I'm falling (brrr)",
    "Hey, hey, hey, lovesick",
  ])("%s is English enough to show once", (line) => {
    expect(isMostlyEnglish(line)).toBe(true);
  });

  it.each([
    "Chalo aaj bazaar chalein",
    "saranghae neol bogo sipeo",
    "Main tera hero", // collision words don't count as known
    "아파도 It's true", // not Latin script
  ])("%s is not", (line) => {
    expect(isMostlyEnglish(line)).toBe(false);
  });
});

describe("hasUnknownRun", () => {
  it("finds two different unknown words in a row", () => {
    expect(hasUnknownRun("bami gipeo, I just wanna dance with you tonight")).toBe(true);
  });

  it.each([
    "Rolling down the highway, feeling alive (skrrt)", // one unknown word
    "I wanna dance with you tonight",
    "oh oh yeah yeah", // vocables
    "skrrt skrrt, I just wanna dance with you tonight", // repeated ad-lib, not distinct
    "brr brr",
  ])("%s has none", (line) => {
    expect(hasUnknownRun(line)).toBe(false);
  });
});
