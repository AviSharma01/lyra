import { describe, it, expect } from "vitest";
import { type LyricLine } from "../../src/lyrics/parseLrc";
import { translateSong } from "../../src/lyrics/translate";
import { escapeHtml, renderJudge } from "./report";
import { evaluate, sentIds, type Call, type ModelRun } from "./score";

// Twenty distinct romanized lines, more than the judging cap.
const song: LyricLine[] = Array.from({ length: 20 }, (_, i) => ({
  timeMs: i * 1000,
  text: `nae sarang${"o".repeat(i + 1)}ya`,
}));

async function modelRun(model: string, tag: string): Promise<ModelRun> {
  const calls: Call[] = [];
  const result = await translateSong(song, {
    callModel: async (prompt) => {
      const response = sentIds(prompt.user)
        .map((id) => `[[${id}]] answer ${tag} ${id}`)
        .join("\n");
      calls.push({ user: prompt.user, response, thinking: "", seconds: 1 });
      return response;
    },
  });
  return {
    model,
    loadSeconds: 1,
    songs: [{ key: "song|artist", label: "test", lines: song, calls, result, seconds: 1 }],
  };
}

describe("escapeHtml", () => {
  it("escapes markup characters", () => {
    expect(escapeHtml(`<b>"Tom" & Jerry</b>`)).toBe(
      "&lt;b&gt;&quot;Tom&quot; &amp; Jerry&lt;/b&gt;",
    );
  });
});

describe("renderJudge", () => {
  it("hides model names behind letters, keeps the key separate, and caps lines per song", async () => {
    const evals = evaluate([await modelRun("qwen2.5:7b", "x"), await modelRun("gemma4:12b", "y")]);
    const { markdown, key } = renderJudge(evals, () => 0);

    expect(markdown).not.toContain("qwen2.5");
    expect(markdown).not.toContain("gemma4");
    expect(Object.keys(key)).toEqual(["A", "B"]);
    expect(Object.values(key).sort()).toEqual(["gemma4:12b", "qwen2.5:7b"]);
    expect(markdown.match(/^### /gm)).toHaveLength(15);

    // Each label's answers belong to the model its key names.
    const tagOf = { "qwen2.5:7b": "x", "gemma4:12b": "y" } as Record<string, string>;
    expect(markdown).toContain(`- A: answer ${tagOf[key.A]} 1`);
    expect(markdown).toContain(`- B: answer ${tagOf[key.B]} 1`);
  });
});
