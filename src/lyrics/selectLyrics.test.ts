import { describe, it, expect } from "vitest";
import { selectLyrics } from "./selectLyrics";
import { normalizeName } from "./normalize";
import type { LrclibEntry } from "./classify";
import { fixtures, type LookupFixture } from "./fixtures/lrclib";

function select(
  f: LookupFixture,
  overrides: { exact?: LrclibEntry | null; search?: LrclibEntry[] | null } = {},
) {
  return selectLyrics(
    overrides.exact !== undefined ? overrides.exact : f.exact,
    overrides.search !== undefined ? overrides.search : f.search,
    normalizeName(f.track),
    Math.round(f.durationMs / 1000),
  );
}

// First line's text identifies which entry was picked ("exact", "search N").
function firstLine(sel: ReturnType<typeof selectLyrics>): string | undefined {
  const r = sel.result;
  return r.status === "synced" || r.status === "plain" ? r.lines[0]?.text : undefined;
}

describe("selectLyrics: logged songs", () => {
  it("Lucky Boy: a synced candidate beats the exact hit's plain lyrics", () => {
    const sel = select(fixtures.luckyBoy);
    expect(sel.result.status).toBe("synced");
    expect(sel.reason).toBe("search_matched");
    // Two synced candidates pass (253s, 256s vs 254s); the closer one wins.
    expect(firstLine(sel)).toBe("search 7 synced");
  });

  it("Khuda Jaane: a plain candidate beats the wrong instrumental flag", () => {
    const sel = select(fixtures.khudaJaane);
    expect(sel.result.status).toBe("plain");
    expect(sel.reason).toBe("instrumental_overridden");
    expect(firstLine(sel)).toBe("search 18 plain");
  });

  it("Bésame Mucho: the exact hit's plain lyrics beat plain candidates", () => {
    const sel = select(fixtures.besameMucho);
    expect(sel.result.status).toBe("plain");
    expect(sel.reason).toBe("plain_exact");
    expect(firstLine(sel)).toBe("exact plain");
  });

  it("Jogi Mahi: after a 404, a plain candidate is used", () => {
    const sel = select(fixtures.jogiMahi);
    expect(sel.result.status).toBe("plain");
    expect(sel.reason).toBe("plain_search");
    expect(firstLine(sel)).toBe("search 0 plain");
  });

  it("plain lines drop the stanza break", () => {
    const sel = select(fixtures.jogiMahi);
    expect(sel.result.status === "plain" && sel.result.lines.map((l) => l.text)).toEqual([
      "search 0 plain",
      "search 0 plain two",
    ]);
  });
});

describe("selectLyrics: synced controls", () => {
  it("La Bamba: an exact synced hit is used as-is", () => {
    const sel = select(fixtures.laBamba);
    expect(sel.result.status).toBe("synced");
    expect(sel.reason).toBe("exact_synced");
    expect(firstLine(sel)).toBe("exact synced");
  });

  it("You're Under Arrest: after a 404, the closest synced candidate is used", () => {
    const sel = select(fixtures.underArrest);
    expect(sel.result.status).toBe("synced");
    expect(sel.reason).toBe("search_matched");
    expect(firstLine(sel)).toBe("search 10 synced");
  });
});

describe("selectLyrics: instrumental", () => {
  it("is returned only when no candidate qualifies", () => {
    const instrumentalOnly = fixtures.khudaJaane.search.filter((c) => c.instrumental);
    const sel = select(fixtures.khudaJaane, { search: instrumentalOnly });
    expect(sel.result.status).toBe("instrumental");
    expect(sel.reason).toBe("exact_instrumental");
  });

  it("beats an exact hit whose plain text is only labels or whitespace", () => {
    const instrumentalOnly = fixtures.khudaJaane.search.filter((c) => c.instrumental);
    for (const plainLyrics of ["[Instrumental]", "[Intro]\n\n[Outro]", "  \n "]) {
      const exact = { ...fixtures.khudaJaane.exact, plainLyrics };
      for (const search of [instrumentalOnly, null]) {
        const sel = select(fixtures.khudaJaane, { exact, search });
        expect(sel.result.status).toBe("instrumental");
        expect(sel.reason).toBe("exact_instrumental");
      }
    }
  });
});

describe("selectLyrics: plain candidates use the gate's title and duration checks", () => {
  const jogi = fixtures.jogiMahi.search[0];

  it("rejects a plain candidate 3s off", () => {
    const sel = select(fixtures.jogiMahi, { search: [{ ...jogi, duration: 298 }] });
    expect(sel.result.status).toBe("none");
    expect(sel.reason).toBe("gate_rejected");
  });

  it("rejects a plain candidate with another title", () => {
    const sel = select(fixtures.jogiMahi, { search: [{ ...jogi, trackName: "Jogi Mahi Remix" }] });
    expect(sel.result.status).toBe("none");
  });

  it("rejects Khuda Jaane's 337.2s plain entry, keeping instrumental", () => {
    const longPlain = fixtures.khudaJaane.search.filter((c) => !c.instrumental && !c.syncedLyrics);
    expect(longPlain.map((c) => c.duration)).toEqual([334, 337.200181]);
    const sel = select(fixtures.khudaJaane, { search: [longPlain[1]] });
    expect(sel.result.status).toBe("instrumental");
  });
});

describe("selectLyrics: search failure keeps today's results", () => {
  it("plain exact hit stays plain", () => {
    const sel = select(fixtures.besameMucho, { search: null });
    expect(sel.result.status).toBe("plain");
    expect(sel.reason).toBe("plain_exact");
  });

  it("instrumental exact hit stays instrumental", () => {
    const sel = select(fixtures.khudaJaane, { search: null });
    expect(sel.result.status).toBe("instrumental");
    expect(sel.reason).toBe("exact_instrumental");
  });

  it("empty exact hit stays none", () => {
    const empty = { ...fixtures.besameMucho.exact, plainLyrics: null };
    const sel = select(fixtures.besameMucho, { exact: empty, search: null });
    expect(sel.result.status).toBe("none");
    expect(sel.reason).toBe("exact_empty");
  });
});
