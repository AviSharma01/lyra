import { describe, it, expect } from "vitest";
import {
  parseNumberedResponse,
  translateSong,
  type CallModel,
  type ModelPrompt,
} from "./translate";
import { type LyricLine } from "./parseLrc";

function lines(...texts: string[]): LyricLine[] {
  return texts.map((text, i) => ({ timeMs: i * 1000, text }));
}

describe("parseNumberedResponse", () => {
  it("parses a well-formed [[N]] response", () => {
    const m = parseNumberedResponse("[[1]] Hello\n[[2]] World");
    expect(m.get(1)).toBe("Hello");
    expect(m.get(2)).toBe("World");
    expect(m.size).toBe(2);
  });

  it("trims whitespace around translation text", () => {
    const m = parseNumberedResponse("[[1]]   foo   ");
    expect(m.get(1)).toBe("foo");
  });

  it("ignores preamble and commentary lines without [[N]] marker", () => {
    const m = parseNumberedResponse("Here are the translations:\n[[1]] Hello\n[[2]] World\nDone.");
    expect(m.size).toBe(2);
    expect(m.get(1)).toBe("Hello");
    expect(m.get(2)).toBe("World");
  });

  it("handles out-of-order numbers correctly", () => {
    const m = parseNumberedResponse("[[3]] Third\n[[1]] First\n[[2]] Second");
    expect(m.get(1)).toBe("First");
    expect(m.get(2)).toBe("Second");
    expect(m.get(3)).toBe("Third");
  });

  it("missing middle number is simply absent from the map", () => {
    const m = parseNumberedResponse("[[1]] foo\n[[3]] baz");
    expect(m.has(2)).toBe(false);
    expect(m.get(1)).toBe("foo");
    expect(m.get(3)).toBe("baz");
  });

  it("first wins on duplicate numbers", () => {
    const m = parseNumberedResponse("[[1]] first\n[[1]] second");
    expect(m.get(1)).toBe("first");
    expect(m.size).toBe(1);
  });

  it("hallucinated number we didn't send is stored but harmless", () => {
    const m = parseNumberedResponse("[[1]] foo\n[[999]] hallucinated");
    expect(m.get(999)).toBe("hallucinated"); // stored
    // assemblePerLine never looks up 999 unless we actually sent 999 lines
  });

  it("empty text after marker is skipped — that line renders original-only", () => {
    const m = parseNumberedResponse("[[1]] \n[[2]] World");
    expect(m.has(1)).toBe(false); // empty → skip
    expect(m.get(2)).toBe("World");
  });

  it("multi-digit numbers parse correctly", () => {
    const m = parseNumberedResponse("[[12]] twelve\n[[100]] hundred");
    expect(m.get(12)).toBe("twelve");
    expect(m.get(100)).toBe("hundred");
  });

  it("old-style N. format is NOT matched (no marker collision)", () => {
    const m = parseNumberedResponse("1. Hello\n2. World");
    expect(m.size).toBe(0);
  });

  it("lyric lines starting with numbers are NOT matched without [[N]] wrapper", () => {
    const m = parseNumberedResponse("1000 reasons\n24 hours");
    expect(m.size).toBe(0);
  });

  it("doubled leading marker is stripped — stored value contains no [[", () => {
    const m = parseNumberedResponse("[[3]] [[3]] some text");
    expect(m.get(3)).toBe("some text");
    expect(m.get(3)).not.toContain("[[");
  });

  it("tripled leading marker collapses to clean text", () => {
    const m = parseNumberedResponse("[[1]] [[1]] [[1]] deeply nested");
    expect(m.get(1)).toBe("deeply nested");
  });
});

// Invented romanized-style lines: every word is unknown, so each one is "translate".
const romanized = (n: number) => Array.from({ length: n }, (_, i) => `haneul${i + 1}eun bam`);

const NUMBERED = "Translate only these numbered lines:\n";

function requestedIds(prompt: ModelPrompt): number[] {
  const section = prompt.user.split(NUMBERED)[1];
  return [...section.matchAll(/^\[\[(\d+)\]\]/gm)].map((m) => Number(m[1]));
}

// Scripted model: answer(id, call) returns the reply text for that id, or null to omit it.
function mockModel(answer: (id: number, call: number) => string | null = (id) => `T:${id}`) {
  const prompts: ModelPrompt[] = [];
  const callModel: CallModel = async (prompt) => {
    prompts.push(prompt);
    const call = prompts.length;
    return requestedIds(prompt)
      .flatMap((id) => {
        const text = answer(id, call);
        return text === null ? [] : [`[[${id}]] ${text}`];
      })
      .join("\n");
  };
  return { callModel, prompts };
}

describe("translateSong", () => {
  it("never calls the model for an all-English song", async () => {
    const { callModel, prompts } = mockModel();
    const t = await translateSong(lines("I wanna stay with you tonight", "oh oh oh", ""), {
      callModel,
    });
    expect(prompts).toHaveLength(0);
    expect(t).toEqual({ kind: "translated", perLine: [null, null, null], cacheable: true });
  });

  it("translates every line in one call when all answers pass", async () => {
    const { callModel, prompts } = mockModel();
    const t = await translateSong(lines(...romanized(3)), { callModel });
    expect(prompts).toHaveLength(1);
    expect(t).toEqual({ kind: "translated", perLine: ["T:1", "T:2", "T:3"], cacheable: true });
  });

  it("a repeated line is sent once and its translation fills every occurrence", async () => {
    const [a, b] = romanized(2);
    const { callModel, prompts } = mockModel();
    const t = await translateSong(lines(a, b, a), { callModel });
    expect(requestedIds(prompts[0])).toEqual([1, 2]);
    expect(t.kind === "translated" && t.perLine).toEqual(["T:1", "T:2", "T:1"]);
  });

  it("retries only the missing and unchanged lines", async () => {
    const song = romanized(5);
    const { callModel, prompts } = mockModel((id, call) => {
      if (call === 1 && id === 3) return null; // missing
      if (call === 1 && id === 4) return song[3]; // returned unchanged
      return `T:${id}`;
    });
    const t = await translateSong(lines(...song), { callModel });
    expect(prompts).toHaveLength(2);
    expect(requestedIds(prompts[1])).toEqual([3, 4]);
    expect(t).toEqual({
      kind: "translated",
      perLine: ["T:1", "T:2", "T:3", "T:4", "T:5"],
      cacheable: true,
    });
  });

  it("a line still failing after its one retry shows original only", async () => {
    const { callModel, prompts } = mockModel((id) => (id === 2 ? null : `T:${id}`));
    const t = await translateSong(lines(...romanized(12)), { callModel });
    expect(prompts).toHaveLength(2); // one retry, never more
    expect(t.kind === "translated" && t.perLine[1]).toBeNull();
    expect(t.kind === "translated" && t.cacheable).toBe(true); // 1 of 12 is within the limit
  });

  it("is not cacheable when too many lines end untranslated", async () => {
    const { callModel } = mockModel((id) => (id === 2 || id === 5 ? null : `T:${id}`));
    const t = await translateSong(lines(...romanized(12)), { callModel });
    expect(t.kind === "translated" && t.cacheable).toBe(false);
  });

  describe("shift signal", () => {
    const english = "I keep waiting for the rain tonight";
    // Lines 2 and 3 (ids 2 and 3) sit either side of the English line.
    const song = ["haneul1eun bam", "haneul2eun bam", english, "haneul3eun bam", "haneul4eun bam"];

    it("two shifted lines retry the whole chunk", async () => {
      const { callModel, prompts } = mockModel((id, call) =>
        call === 1 && (id === 2 || id === 3) ? english : `T:${id}`,
      );
      const t = await translateSong(lines(...song), { callModel });
      expect(requestedIds(prompts[1])).toEqual([1, 2, 3, 4]);
      expect(t.kind === "translated" && t.perLine).toEqual(["T:1", "T:2", null, "T:3", "T:4"]);
    });

    it("one shifted line is retried on its own", async () => {
      const { callModel, prompts } = mockModel((id, call) =>
        call === 1 && id === 2 ? english : `T:${id}`,
      );
      await translateSong(lines(...song), { callModel });
      expect(requestedIds(prompts[1])).toEqual([2]);
    });
  });

  describe("chunks", () => {
    it("reports each chunk as it finishes", async () => {
      const { callModel } = mockModel();
      const seen: number[] = [];
      await translateSong(lines(...romanized(13)), {
        callModel,
        onChunk: (perLine) => seen.push(perLine.filter((t) => t !== null).length),
      });
      expect(seen).toEqual([7, 13]);
    });

    it("every chunk prompt starts with the same context prefix", async () => {
      const { callModel, prompts } = mockModel();
      await translateSong(lines(...romanized(13)), { callModel });
      expect(prompts).toHaveLength(2);
      const prefix = (p: ModelPrompt) => p.system + p.user.split(NUMBERED)[0];
      expect(prefix(prompts[0])).toBe(prefix(prompts[1]));
      expect(requestedIds(prompts[1])).toEqual([8, 9, 10, 11, 12, 13]);
    });
  });

  describe("errors", () => {
    const failing = (failOn: number, inner: CallModel): CallModel => {
      let calls = 0;
      return async (prompt, signal) => {
        if (++calls === failOn) throw new Error("Ollama down");
        return inner(prompt, signal);
      };
    };

    it("fails when the first call throws", async () => {
      const t = await translateSong(lines(...romanized(3)), {
        callModel: failing(1, mockModel().callModel),
      });
      expect(t).toEqual({ kind: "failed" });
    });

    it("keeps earlier chunks when a later chunk throws, but does not cache", async () => {
      const t = await translateSong(lines(...romanized(13)), {
        callModel: failing(2, mockModel().callModel),
      });
      expect(t.kind).toBe("translated");
      if (t.kind !== "translated") return;
      expect(t.perLine.slice(0, 7).every((x) => x !== null)).toBe(true);
      expect(t.perLine.slice(7).every((x) => x === null)).toBe(true);
      expect(t.cacheable).toBe(false);
    });

    it("a retry that throws keeps the first answers; within the limit it is still cacheable", async () => {
      const inner = mockModel((id) => (id === 2 ? null : `T:${id}`)).callModel;
      const t = await translateSong(lines(...romanized(12)), { callModel: failing(2, inner) });
      expect(t.kind).toBe("translated");
      if (t.kind !== "translated") return;
      expect(t.perLine[1]).toBeNull();
      expect(t.perLine.filter((x) => x !== null)).toHaveLength(11);
      expect(t.cacheable).toBe(true);
    });

    it("a retry that throws with more failures than the limit is not cacheable", async () => {
      const inner = mockModel((id) => (id === 2 || id === 5 ? null : `T:${id}`)).callModel;
      const t = await translateSong(lines(...romanized(12)), { callModel: failing(2, inner) });
      expect(t.kind === "translated" && t.cacheable).toBe(false);
    });

    it("an aborted retry is not swallowed", async () => {
      const controller = new AbortController();
      let calls = 0;
      const callModel: CallModel = async () => {
        if (++calls === 2) {
          controller.abort();
          throw new Error("aborted");
        }
        return "[[1]] T:1";
      };
      const t = await translateSong(lines(...romanized(2)), {
        callModel,
        signal: controller.signal,
      });
      expect(t).toEqual({ kind: "failed" });
    });
  });
});
