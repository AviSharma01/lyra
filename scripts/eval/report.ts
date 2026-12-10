import { pct, SCAN_THRESHOLDS, type ItemResult, type ModelEval } from "./score";

// Judging the whole of a long song adds little; the same first lines are used for every model.
const JUDGE_LINES_PER_SONG = 15;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function summaryRows(evals: ModelEval[]): string[][] {
  return evals.map(({ summary: s, gate }) => [
    s.model,
    gate.pass ? "PASS" : `FAIL: ${gate.reasons.join("; ")}`,
    `${s.firstReturned}/${s.firstAsked} (${pct(s.firstAsked ? s.firstReturned / s.firstAsked : 1)})`,
    `${s.unchanged}/${s.translateFirst} (${pct(s.translateFirst ? s.unchanged / s.translateFirst : 0)})`,
    String(s.shifted),
    String(s.retries),
    String(s.untranslated),
    `${s.cacheable}/${s.songs}`,
    String(s.failed),
    String(s.thinkingLeaks),
    String(s.errors),
    s.medianSeconds.toFixed(1),
    s.totalSeconds.toFixed(0),
    s.loadSeconds.toFixed(1),
  ]);
}

const SUMMARY_HEADER = [
  "Model",
  "Gate",
  "Numbers returned",
  "Non-English unchanged",
  "Shift flags",
  "Retries",
  "Untranslated",
  "Cacheable",
  "Failed",
  "Thinking leaks",
  "Call errors",
  "Median s/song",
  "Total s",
  "Load s",
];

export function renderTerminal(evals: ModelEval[]): string {
  const rows = [SUMMARY_HEADER, ...summaryRows(evals)];
  const widths = SUMMARY_HEADER.map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c])).join("  ")).join("\n");
}

const table = (header: string[], rows: string[][]) =>
  `<table><thead><tr>${header.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>` +
  `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td dir="auto">${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

function cell(r: ItemResult): string {
  const marks = [
    r.outcomes.includes("shifted") ? "⚠" : "",
    r.outcomes.includes("unchanged") ? "=" : "",
    r.fromRetry ? "↺" : "",
  ].join("");
  const mark = marks ? `<span class="mark">${marks}</span> ` : "";
  if (r.final !== null) return mark + escapeHtml(r.final);
  if (r.item.cls === "short-english" && r.outcomes.includes("english"))
    return `${mark}<span class="dim">(kept as English)</span>`;
  return `${mark}<span class="mark">∅</span>`;
}

function songSection(evals: ModelEval[], index: number): string {
  const { run, analysis } = evals[0].songs[index];
  const meta = evals
    .map(({ model, songs }) => {
      const { run: r } = songs[index];
      const state =
        r.result.kind === "failed" ? "failed" : r.result.cacheable ? "cacheable" : "not cacheable";
      return `${escapeHtml(model)}: ${r.seconds.toFixed(1)} s, ${r.calls.length} calls, ${state}`;
    })
    .join(" · ");
  const rows = analysis.items.map((r, i) => [
    String(r.item.id),
    escapeHtml(r.item.text) +
      (r.occurrences > 1 ? ` <span class="dim">×${r.occurrences}</span>` : ""),
    ...evals.map(({ songs }) => cell(songs[index].analysis.items[i])),
  ]);
  if (analysis.englishNotSent > 0)
    rows.push([
      "",
      `<span class="dim">${analysis.englishNotSent} English lines not sent</span>`,
      ...evals.map(() => ""),
    ]);
  return (
    `<h2 dir="auto">${escapeHtml(run.key)} <span class="dim">${escapeHtml(run.label)}</span></h2>` +
    `<p class="dim">${meta}</p>` +
    table(["#", "Original", ...evals.map((e) => e.model)], rows)
  );
}

function scanSection(evals: ModelEval[]): string {
  const counts = evals.map(({ model, summary }) => [
    escapeHtml(model),
    ...summary.scanCounts.map(String),
  ]);
  const rows = evals.flatMap(({ model, songs }) =>
    songs.flatMap(({ run, analysis }) =>
      analysis.scan.map((r) => [
        escapeHtml(model),
        escapeHtml(run.key),
        escapeHtml(r.original),
        escapeHtml(r.answer),
        escapeHtml(r.neighbour),
        r.score.toFixed(2),
      ]),
    ),
  );
  rows.sort((a, b) => Number(b[5]) - Number(a[5]));
  return (
    "<h2>Shift threshold scan</h2>" +
    "<p>Accepted answers that resemble a neighbouring line (0.5 and up). Empty while the " +
    "shift check itself is at 0.5; mark any row as a real shift or a false alarm.</p>" +
    table(["Model", ...SCAN_THRESHOLDS.map((t) => `≥ ${t}`)], counts) +
    table(["Model", "Song", "Original", "Accepted answer", "Neighbour", "Score"], rows)
  );
}

const STYLE = `
body { font: 14px -apple-system, system-ui, sans-serif; margin: 24px; color: #222; }
table { border-collapse: collapse; margin: 8px 0 24px; }
th, td { border: 1px solid #ddd; padding: 4px 8px; vertical-align: top; text-align: start; }
th { background: #f4f4f4; position: sticky; top: 0; }
.dim { color: #888; font-weight: normal; }
.mark { color: #c33; font-weight: bold; }
`;

export function renderHtml(evals: ModelEval[], title: string): string {
  if (evals.length === 0) return "";
  const songs = evals[0].songs.map((_, i) => songSection(evals, i)).join("\n");
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body>
<h1>${escapeHtml(title)}</h1>
${table(
  SUMMARY_HEADER,
  summaryRows(evals).map((r) => r.map(escapeHtml)),
)}
<p class="dim">Marks: ⚠ shift-flagged · = returned unchanged · ↺ final answer came from the retry · ∅ ended untranslated.</p>
${scanSection(evals)}
${songs}
</body></html>
`;
}

// Fisher–Yates; random is injected so tests can fix the order.
function shuffled<T>(items: T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Model names are replaced by shuffled letters so the meaning scores are given blind.
export function renderJudge(
  evals: ModelEval[],
  random: () => number,
): { markdown: string; key: Record<string, string> } {
  const order = shuffled(evals, random);
  const labelled = order.map((e, i) => ({ label: String.fromCharCode(65 + i), e }));
  const key = Object.fromEntries(labelled.map(({ label, e }) => [label, e.model]));
  const out = [
    "# Blind judging",
    "",
    "Score each answer 0 (wrong), 1 (partly right), 2 (correct). Untranslated scores 0.",
  ];
  evals[0]?.songs.forEach(({ run, analysis }, s) => {
    const lines = analysis.items
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.item.cls === "translate")
      .slice(0, JUDGE_LINES_PER_SONG);
    if (lines.length === 0) return;
    out.push("", `## ${run.key} (${run.label})`);
    for (const { r, i } of lines) {
      out.push("", `### ${r.item.id}. ${r.item.text}`);
      for (const { label, e } of labelled) {
        const answer = e.songs[s].analysis.items[i].final;
        out.push(`- ${label}: ${answer ?? "(untranslated)"}`);
      }
    }
  });
  return { markdown: out.join("\n") + "\n", key };
}
