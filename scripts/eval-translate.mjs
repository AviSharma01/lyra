// Phase 12b dev tool: runs candidate Ollama models through the real translation pipeline on
// songs from the local lyric cache. Node I/O lives here; the logic is typed TS in scripts/eval,
// loaded through Vite so the pipeline's `?raw` import works outside the app.
// Usage: npm run eval:translate [-- --models a,b] [-- --songs <key substring>]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runnerImport } from "vite";

const DEFAULT_MODELS = [
  "qwen2.5:7b",
  "qwen2.5:14b",
  "qwen3.5:9b",
  "gemma4:12b",
  "aya-expanse:8b",
];
const DB_PATH = join(
  homedir(),
  "Library/Application Support/com.avi.lyra/lyrics.db",
);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EVAL_DIR = join(ROOT, "eval");

const { values } = parseArgs({
  options: { models: { type: "string" }, songs: { type: "string" } },
});
const models = values.models ? values.models.split(",") : DEFAULT_MODELS;

// eval/songs.json: [{ "key": "title|artist", "label": "what it covers" }]
const config = JSON.parse(readFileSync(join(EVAL_DIR, "songs.json"), "utf8"));
const db = new DatabaseSync(DB_PATH, { readOnly: true });
const query = db.prepare("SELECT data FROM cached_lyrics WHERE key = ?");
const songs = config
  .filter(({ key }) => !values.songs || key.includes(values.songs))
  .flatMap(({ key, label }) => {
    const row = query.get(key);
    const lines = row ? JSON.parse(row.data).lines : [];
    if (!Array.isArray(lines) || lines.length === 0) {
      console.warn(`skip ${key}: not in the cache, or no lines`);
      return [];
    }
    return [{ key, label, lines }];
  });
db.close();

const d = new Date();
const pad = (n) => String(n).padStart(2, "0");
const name = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
const outDir = join(EVAL_DIR, name);
mkdirSync(outDir, { recursive: true });

const ram = totalmem();
console.log(
  `RAM ${(ram / 2 ** 30).toFixed(0)} GB · ${songs.length} songs · ${models.join(", ")}`,
);
console.log(`writing to ${outDir}`);

const { module } = await runnerImport(join(ROOT, "scripts/eval/run.ts"), {
  configFile: false,
  logLevel: "error",
});
await module.runEval({
  models,
  songs,
  ramBytes: ram,
  title: `Translation eval ${name}`,
  write: (file, content) => writeFileSync(join(outDir, file), content),
  log: console.log,
});
