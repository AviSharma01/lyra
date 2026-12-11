import { describe, it, expect } from "vitest";
import { collapseEnglish, pairParts } from "./lyricPair";

describe("pairParts", () => {
  it("a translated line: original as caption, translation as the big line", () => {
    expect(pairParts("saranghae neol", "I love you", false)).toEqual({
      caption: "saranghae neol",
      main: "I love you",
    });
  });

  it("an awaited line holds a placeholder under its caption", () => {
    expect(pairParts("saranghae neol", null, true)).toEqual({
      caption: "saranghae neol",
      main: null,
    });
  });

  it("an untranslated line that isn't awaited is the big line on its own", () => {
    expect(pairParts("hello there", null, false)).toEqual({ caption: null, main: "hello there" });
  });

  it("an English pass-through renders once", () => {
    expect(pairParts("Hold me close", "hold me close.", false)).toEqual({
      caption: null,
      main: "Hold me close",
    });
  });

  it("a blank line is a note", () => {
    expect(pairParts("  ", null, true)).toEqual({ caption: null, main: "♪" });
  });
});

describe("collapseEnglish", () => {
  it("ignores case and trailing punctuation only", () => {
    expect(collapseEnglish("Hello!", "hello")).toBe(true);
    expect(collapseEnglish("Hello there", "hello")).toBe(false);
  });
});
