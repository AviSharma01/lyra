import wordListRaw from "./data/english-words.txt?raw";

// skip: nothing to translate (clearly English, vocables only, or no letters).
// short-english: every word is English but the line is too short to be sure; sent, and an
//   unchanged answer is accepted as English.
// translate: everything else. Uncertain always lands here, so romanized lines are never skipped.
export type LineClass = "skip" | "short-english" | "translate";

const MIN_ENGLISH_TOKENS = 3;
// Nearly all: below 10 tokens this means every token.
const ENGLISH_RATIO = 0.9;

// Short tokens are where romanized words collide with English ("ho", "tu", "mi", "de"),
// so 1–2 letter words count as English only from this list.
const SHORT_WORDS = new Set(
  "a i am an as at be by do go he hi if in is it me my no of ok on or so to up us we em ya".split(
    " ",
  ),
);

// Lyric contractions and slang missing from 3esl.
const LYRIC_WORDS = new Set([
  "i'm",
  "i've",
  "i'll",
  "i'd",
  "you're",
  "you've",
  "you'll",
  "you'd",
  "he's",
  "she's",
  "it's",
  "we're",
  "we've",
  "we'll",
  "we'd",
  "they're",
  "they've",
  "they'll",
  "they'd",
  "that's",
  "there's",
  "what's",
  "who's",
  "where's",
  "how's",
  "doesn't",
  "didn't",
  "couldn't",
  "wouldn't",
  "shouldn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "haven't",
  "hasn't",
  "hadn't",
  "tryna",
  "gimme",
  "lemme",
  "kinda",
  "sorta",
  "outta",
  "cuz",
  "nah",
  "yup",
  "tho",
  "imma",
  "gon",
]);

// English words that are also common romanized Hindi/Korean/Spanish words, so a line made
// only of them may not be English when the song around it isn't.
const COLLISION_WORDS = new Set(
  (
    "sun mere hum main sang rang pal bin nan do con sin son " +
    "man tab jab mat ban dam par bam bit nun dal dime come tan mar pan"
  ).split(" "),
);

// Compared after collapsing repeated letters, so "ooooh", "yeahhh" and "mmm" match.
const VOCABLES = new Set("oh ah uh huh hey yeah ye na la da m hm woah whoa wo ha eh ay".split(" "));

// [stripped suffix, replacement] for regular inflections: loves, kisses, cries, loved, lived,
// cried, falling, dancing, slowly.
const SUFFIXES: [string, string][] = [
  ["s", ""],
  ["es", ""],
  ["ies", "y"],
  ["ed", ""],
  ["ed", "e"],
  ["ied", "y"],
  ["ing", ""],
  ["ing", "e"],
  ["ly", ""],
  ["'s", ""],
];

const NON_LATIN_LETTER = /(?=\p{L})\P{Script=Latin}/u;

let wordSet: Set<string> | null = null;
function englishWords(): Set<string> {
  wordSet ??= new Set(wordListRaw.split("\n").filter((w) => w !== "" && !w.startsWith("#")));
  return wordSet;
}

// Lowercase words with surrounding punctuation stripped; tokens without letters (numbers,
// "♪") are dropped. Shared with the response checks in translatePlan.ts.
export function lineTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .split(/[\s\-–—]+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((t) => /\p{L}/u.test(t));
}

function isVocable(token: string): boolean {
  return VOCABLES.has(token.replace(/(.)\1+/g, "$1"));
}

const inList = (word: string) => word.length >= 3 && englishWords().has(word);

function baseForms(word: string): string[] {
  const forms: string[] = [];
  for (const [suffix, replacement] of SUFFIXES) {
    if (!word.endsWith(suffix)) continue;
    const base = word.slice(0, -suffix.length);
    forms.push(base + replacement);
    // Doubled consonant: running → run, stopped → stop.
    if (replacement === "" && base[base.length - 1] === base[base.length - 2]) {
      forms.push(base.slice(0, -1));
    }
  }
  return forms;
}

function isEnglishWord(token: string): boolean {
  if (token.length <= 2) return SHORT_WORDS.has(token);
  if (LYRIC_WORDS.has(token) || inList(token) || baseForms(token).some(inList)) return true;
  // Dropped g, whose apostrophe the tokenizer already stripped: dancin' → dancing.
  return token.endsWith("in") && [token + "g", ...baseForms(token + "g")].some(inList);
}

export function classifyLine(text: string): LineClass {
  const tokens = lineTokens(text);
  if (tokens.length === 0 || tokens.every(isVocable)) return "skip";
  if (NON_LATIN_LETTER.test(text)) return "translate";
  const known = tokens.filter((t) => isVocable(t) || isEnglishWord(t)).length;
  if (tokens.length >= MIN_ENGLISH_TOKENS && known >= tokens.length * ENGLISH_RATIO) return "skip";
  return known === tokens.length ? "short-english" : "translate";
}

// For the response check: a sent line the model returned unchanged is English (shown once)
// when it is Latin script and at least two thirds known words, like "Under pressure, body
// sweating, can you focus? (Yah)". Collision words don't count, so a romanized line built from
// them still fails as untranslated.
export function isMostlyEnglish(text: string): boolean {
  if (NON_LATIN_LETTER.test(text)) return false;
  const tokens = lineTokens(text);
  const known = tokens.filter(
    (t) => !COLLISION_WORDS.has(t) && (isVocable(t) || isEnglishWord(t)),
  ).length;
  return tokens.length > 0 && known * 3 >= tokens.length * 2;
}

// Two different unknown words in a row look like a romanized clause, not a stray name or a
// repeated ad-lib ("skrrt skrrt"). Only applied in foreign songs (translatePlan.ts).
export function hasUnknownRun(text: string): boolean {
  let run = 0;
  let prev = "";
  for (const t of lineTokens(text)) {
    if (isVocable(t) || isEnglishWord(t)) run = 0;
    else if (t !== prev) run++;
    if (run >= 2) return true;
    prev = t;
  }
  return false;
}

export function hasCollisionWord(text: string): boolean {
  return lineTokens(text).some((t) => COLLISION_WORDS.has(t));
}
