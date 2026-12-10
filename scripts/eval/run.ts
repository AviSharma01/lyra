import { type LyricLine } from "../../src/lyrics/parseLrc";
import { translateSong, type CallModel, type ModelPrompt } from "../../src/lyrics/translate";
import { renderHtml, renderJudge, renderTerminal } from "./report";
import { evaluate, type Call, type ModelRun, type SongRun } from "./score";

const OLLAMA = "http://localhost:11434";
// The chosen model runs beside everyday apps, so anything over half the RAM is out.
const MAX_RAM_SHARE = 0.5;

export interface EvalSong {
  key: string;
  label: string;
  lines: LyricLine[];
}

export interface EvalOptions {
  models: string[];
  songs: EvalSong[];
  ramBytes: number;
  title: string;
  write: (name: string, content: string) => void;
  log: (message: string) => void;
}

interface ChatResponse {
  message: { content: string; thinking?: string };
}

const gb = (bytes: number) => (bytes / 2 ** 30).toFixed(1);
const since = (start: number) => (performance.now() - start) / 1000;

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(OLLAMA + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

// The app's ollamaChat body, plus think:false so thinking models answer directly.
async function chat(
  model: string,
  { system, user }: ModelPrompt,
): Promise<ChatResponse["message"]> {
  const data = await post<ChatResponse>("/api/chat", {
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    stream: false,
    think: false,
  });
  return data.message;
}

async function installedSizes(): Promise<Map<string, number>> {
  const res = await fetch(`${OLLAMA}/api/tags`);
  if (!res.ok) throw new Error(`Ollama ${res.status}: is it running?`);
  const data = (await res.json()) as { models: { name: string; size: number }[] };
  return new Map(data.models.map((m) => [m.name, m.size]));
}

function recorder(model: string, calls: Call[]): CallModel {
  return async (prompt) => {
    const start = performance.now();
    try {
      const { content, thinking = "" } = await chat(model, prompt);
      calls.push({ user: prompt.user, response: content, thinking, seconds: since(start) });
      return content;
    } catch (err) {
      calls.push({
        user: prompt.user,
        response: "",
        thinking: "",
        seconds: since(start),
        error: String(err),
      });
      throw err;
    }
  };
}

async function runModel(
  model: string,
  songs: EvalSong[],
  log: EvalOptions["log"],
): Promise<ModelRun> {
  log(`${model}: loading`);
  const loadStart = performance.now();
  await chat(model, { system: "Reply with one word.", user: "Hi" });
  const loadSeconds = since(loadStart);

  const runs: SongRun[] = [];
  for (const song of songs) {
    const calls: Call[] = [];
    const start = performance.now();
    const result = await translateSong(song.lines, { callModel: recorder(model, calls) });
    const seconds = since(start);
    runs.push({ ...song, calls, result, seconds });
    const state =
      result.kind === "failed" ? "failed" : result.cacheable ? "cacheable" : "not cacheable";
    log(`  ${song.key}: ${seconds.toFixed(1)} s, ${calls.length} calls, ${state}`);
  }
  // Free the memory before the next model loads.
  await post("/api/generate", { model, keep_alive: 0 });
  return { model, loadSeconds, songs: runs };
}

function writeOutputs(runs: ModelRun[], { title, write }: EvalOptions): string {
  const evals = evaluate(runs);
  write("report.html", renderHtml(evals, title));
  write(
    "scores.json",
    JSON.stringify(
      evals.map(({ summary, gate }) => ({ summary, gate })),
      null,
      2,
    ),
  );
  const judge = renderJudge(evals, Math.random);
  write("judge.md", judge.markdown);
  write("judge-key.json", JSON.stringify(judge.key, null, 2));
  const calls = runs.flatMap((r) =>
    r.songs.flatMap((s) =>
      s.calls.map((c) => JSON.stringify({ model: r.model, song: s.key, ...c })),
    ),
  );
  write("calls.jsonl", calls.join("\n") + "\n");
  return renderTerminal(evals);
}

export async function runEval(options: EvalOptions): Promise<void> {
  const { models, songs, ramBytes, log } = options;
  const installed = await installedSizes();
  const runs: ModelRun[] = [];
  let summary = "";
  for (const model of models) {
    const size = installed.get(model);
    if (size === undefined) {
      log(`skip ${model}: not installed (ollama pull ${model})`);
      continue;
    }
    if (size > ramBytes * MAX_RAM_SHARE) {
      log(`skip ${model}: ${gb(size)} GB is over half of ${gb(ramBytes)} GB RAM`);
      continue;
    }
    try {
      runs.push(await runModel(model, songs, log));
    } catch (err) {
      // Only the load call or unload can throw here; translateSong degrades on its own.
      log(`skip ${model}: ${String(err)}`);
      continue;
    }
    // Rewritten after every model, so a crash later keeps what finished.
    summary = writeOutputs(runs, options);
  }
  log("\n" + summary);
}
