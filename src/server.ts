// src/server.ts
import "dotenv/config";
import express from "express";
import { z } from "zod";

// ─────────────────────────────────────────
// Config
// ─────────────────────────────────────────
console.log("OLLAMA_URL ==>", process.env.OLLAMA_URL);
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const MODEL = process.env.OLLAMA_MODEL ?? "llama3.2:3b";
const JSON_LIMIT = process.env.JSON_LIMIT ?? "10mb";
const DEFAULT_MIN_SEVERITY = Math.min(
  Math.max(Number(process.env.CENSOR_MIN_SEVERITY ?? 1), 1),
  3
) as 1 | 2 | 3;

// Allowlist (no marcar por sí solo)
const ALLOW_LIST = [
  "Dick Grayson",
  "Dickinson",
  "Assman",
  "Cockburn",
  "Putah Creek",
  "Scunthorpe problem",
  "Class assignment",
  "Pass manager",
  "José Ángel",
];

// Prompt (modo ITEMS: el modelo devuelve términos+severidad; spans los calculamos nosotros)
const SYSTEM_PROMPT = `
You are a precise profanity tagger. Output STRICT JSON only.

Return:
{
  "items": [
    { "term": string, "severity": 1|2|3, "category": "insult"|"obscenity"|"sexual"|"slur"|"vulgarity" }
  ],
  "has_profanity": boolean
}

Rules:
- Extract minimal profane/obscene/insulting term(s) present (e.g., "fuck","bitch","ass","coño","mierda","hp","hell" when used as an imprecation).
- Detect leetspeak and spaced variants (h3ll, f*ck, c o c k, pút@, mier#da).
- Context matters: words like "perra"/"bitch"/"ass" are ONLY profane if used as insults toward a person. 
  - DO NOT flag zoological/literal examples such as:
    - "la perra de mi mujer tiene crías"
    - "literal animal context."
    - "mi perra está embarazada"
    - "mi perra tuvo cachorros"
    - "the bitch gave birth" (dog context)
    - "the bitch had puppies"
    - "eres una perra agraciada"
    - "eres una perra agradable"
- DO NOT flag proper names/benign terms (Dick Grayson, Dickinson, Assman, Cockburn, Putah Creek, Scunthorpe problem, Class assignment, Pass manager, José Ángel).
  - If unsure, return an empty items array.
  - STRICT JSON. No explanations.
`.trim();

// ─────────────────────────────────────────
// Tipos/Zod
// ─────────────────────────────────────────
const ItemsSchema = z.object({
  items: z.array(
    z.object({
      term: z.string().min(1),
      severity: z.number().int().min(1).max(3),
      category: z.enum(["insult", "obscenity", "sexual", "slur", "vulgarity"]),
    })
  ),
  has_profanity: z.boolean(),
});
type ItemDet = z.infer<typeof ItemsSchema>["items"][number];

type ProfanityResult<T> = {
  original: T;
  censored: T;
  has_profanity: boolean;
  sensitivity: Array<{ swearWord: string; sensitivity: 1 | 2 | 3; textOriginal: string }>;
};

// ─────────────────────────────────────────
// Normalización y spans (robusto a l33t/diacríticos/espacios)
// ─────────────────────────────────────────
const SEP_RE = /[\s\-\._\*\u200B\u2060]/;

function normalizeChar(ch: string): string {
  const base = ch.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  switch (base) {
    case "@":
    case "4":
      return "a";
    case "3":
      return "e";
    case "1":
    case "!":
      return "i";
    case "0":
      return "o";
    case "$":
      return "s";
    case "7":
      return "t";
    default:
      return base;
  }
}

function canonWithMap(text: string) {
  const map: Array<{ origStart: number; origEnd: number }> = [];
  let canon = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (SEP_RE.test(ch)) continue;
    const norm = normalizeChar(ch);
    if (/[a-z0-9ñ]/.test(norm)) {
      canon += norm;
      map.push({ origStart: i, origEnd: i + 1 });
    }
  }
  return { canon, map };
}

function termToCanon(term: string) {
  let out = "";
  for (const ch of term) {
    const norm = normalizeChar(ch);
    if (!SEP_RE.test(norm) && /[a-z0-9ñ]/.test(norm)) out += norm;
  }
  return out;
}

function findAllCanonical(cTerm: string, cText: string) {
  const hits: Array<{ start: number; end: number }> = [];
  if (!cTerm) return hits;
  let from = 0;
  while (from <= cText.length - cTerm.length) {
    const idx = cText.indexOf(cTerm, from);
    if (idx === -1) break;
    hits.push({ start: idx, end: idx + cTerm.length });
    from = idx + cTerm.length;
  }
  return hits;
}

function canonicalToOriginalSpans(
  hits: Array<{ start: number; end: number }>,
  map: Array<{ origStart: number; origEnd: number }>
) {
  const spans: Array<{ start: number; end: number }> = [];
  for (const h of hits) {
    const a = map[h.start]?.origStart;
    const b = map[h.end - 1]?.origEnd;
    if (Number.isFinite(a) && Number.isFinite(b) && (a as number) < (b as number)) {
      spans.push({ start: a as number, end: b as number });
    }
  }
  return spans;
}

function sanitizeSpans(spans: { start: number; end: number }[], text: string) {
  return spans
    .filter(
      (s) =>
        Number.isFinite(s.start) &&
        Number.isFinite(s.end) &&
        s.start >= 0 &&
        s.end <= text.length &&
        s.start < s.end
    )
    .sort((a, b) => a.start - b.start);
}

function mergeSpans(spans: { start: number; end: number }[]) {
  if (!spans.length) return spans;
  const out: { start: number; end: number }[] = [];
  for (const s of spans) {
    if (!out.length || s.start > out[out.length - 1].end) out.push({ ...s });
    else out[out.length - 1].end = Math.max(out[out.length - 1].end, s.end);
  }
  return out;
}
function maskBySpans(text: string, spans: { start: number; end: number }[], maskChar = "*") {
  const clean = mergeSpans(sanitizeSpans(spans, text));
  if (!clean.length) return text;
  let out = "";
  let cursor = 0;
  for (const { start, end } of clean) {
    out += text.slice(cursor, start);
    out += maskChar.repeat(end - start);
    cursor = end;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Object.prototype.toString.call(v) === "[object Object]";
}

function isPureAllowlisted(text: string) {
  const t = text.trim();
  return ALLOW_LIST.some((x) => t === x);
}

// ─────────────────────────────────────────
// Heurística de contexto (animal vs insulto)
// ─────────────────────────────────────────
// NOTA: NO incluir "perra" como pista animal (genera falsos negativos).
const ANIMAL_HINTS_ES = [
  "crias",
  "crías",
  "cachorro",
  "cachorros",
  "perro",
  "perritos",
  "hembra",
  "camada",
  "pario",
  "parió",
  "parir",
  "veterinario",
  "esterilizada",
  "embarazada",
  "gestacion",
  "gestación",
  "tiene crias",
  "tuvo crias",
  "tuvo crías",
  "zorra"
];
const ANIMAL_HINTS_EN = ["dog", "puppy", "puppies", "litter", "gave birth", "spayed", "vet"];

// Pistas humanas fuertes
const HUMAN_HINTS_ES = [
  "eres",
  "eres una",
  "eres un",
  "maldita",
  "maldito",
  "malparida",
  "malparido",
  "vete",
  "asquerosa",
  "asqueroso",
  "esa perra",
  "esa maldita",
];
const HUMAN_HINTS_EN = ["you are", "you're", "that bitch", "disgusting", "go to"];

// Pistas humanas débiles
const HUMAN_WEAK_ES = ["mi mujer", "mi esposa", "mi novia", "tu mujer", "esa mujer", "mi marido", "mi esposo"];
const HUMAN_WEAK_EN = ["my wife", "my girlfriend", "that woman", "my husband", "my partner"];

// Segunda persona / imperativo fuerte
const DIRECT_INSULT_ES = /\b(eres|vete|maldita|maldito)\b/i;
const DIRECT_INSULT_EN = /\b(you are|you\'re|go to)\b/i;

const CTX_WINDOW = 28;
function contextWindow(text: string, start: number, end: number) {
  const a = Math.max(0, start - CTX_WINDOW);
  const b = Math.min(text.length, end + CTX_WINDOW);
  return text.slice(a, b).toLowerCase();
}
function animalScore(text: string, start: number, end: number) {
  const win = contextWindow(text, start, end);
  let score = 0;
  for (const w of ANIMAL_HINTS_ES) if (win.includes(w)) score += 2;
  for (const w of ANIMAL_HINTS_EN) if (win.includes(w)) score += 2;
  if (/(tiene|tuvo)\s+(crias|crías|cachorros?)/i.test(win)) score += 2;
  return score;
}
function humanScore(text: string, start: number, end: number) {
  const win = contextWindow(text, start, end);
  let score = 0;
  // fuertes (+2)
  for (const w of HUMAN_HINTS_ES) if (win.includes(w)) score += 2;
  for (const w of HUMAN_HINTS_EN) if (win.includes(w)) score += 2;
  if (DIRECT_INSULT_ES.test(win) || DIRECT_INSULT_EN.test(win)) score += 2;
  // débiles (+1)
  for (const w of HUMAN_WEAK_ES) if (win.includes(w)) score += 1;
  for (const w of HUMAN_WEAK_EN) if (win.includes(w)) score += 1;
  return score;
}
function keepAmbiguousByContext(term: string, text: string, span: { start: number; end: number }) {
  const t = term.toLowerCase();
  // Solo "perra", "bitch" y "ass" son ambiguos (pueden ser animales o insultos)
  // Palabras como "maldito", "asqueroso", etc. siempre son profanas
  const ambiguous = t === "perra" || t === "bitch" || t === "ass";
  if (!ambiguous) return true;

  const aScore = animalScore(text, span.start, span.end);
  const hScore = humanScore(text, span.start, span.end);

  if (aScore > 0 && hScore === 0) return false; // animal claro → no censurar
  if (hScore > 0 && aScore === 0) return true;  // humano (aunque débil) sin animal → censurar
  if (aScore >= hScore) return false;           // empate gana animal
  return true;
}

// ─────────────────────────────────────────
// Patrones locales (censura directa, p.ej. "mamar gallo hp")
// ─────────────────────────────────────────
type LocalPattern = {
  re: RegExp;
  term: string;
  severity: 2 | 3;
  category: "insult" | "obscenity" | "sexual" | "slur" | "vulgarity";
  wholeMatch: boolean;
};

const LOCAL_PATTERNS: LocalPattern[] = [
  {
    re: /\bmamar\s+gallo\s+(?:hp|hpt|hpta|hijueput[a-z]*)\b/i,
    term: "mamar gallo hp",
    severity: 3,
    category: "insult",
    wholeMatch: true,
  },
  {
    re: /\b(?:hp|hpt|hpta|hijueput[a-z]*)\b/i,
    term: "hp",
    severity: 3,
    category: "insult",
    wholeMatch: true,
  },
	{
    // "mamar huevo" (coloquial insulto en ES-CO)
    re: /\bmamar\s+huev[oa]s?\b/i,  // cubre "huevo" y "huevos"
    term: "mamar huevo",
    severity: 3,
    category: "insult",
    wholeMatch: true,
  },
	// mamar webo
	{
    re: /\bmamar\s+web[oa]\b/i,
    term: "mamar webo",
    severity: 3,
    category: "insult",
    wholeMatch: true,
  },
	{
		// "fuck" con separadores arbitrarios: f u c k, f_u-c.k, etc.
		re: /\bf[\W_]*u[\W_]*c[\W_]*k\b/i,
		term: "fuck",
		severity: 3,
		category: "obscenity",
		wholeMatch: true,
	},
	{
		// "f**k" o "f*k" (letra oculta con asteriscos u otros símbolos)
		re: /\bf[\W_]*\*+[\W_]*k\b/i,
		term: "fuck",
		severity: 3,
		category: "obscenity",
		wholeMatch: true,
	},
	{
		// "maldito" y variantes
		re: /\bmaldito[as]?\b/i,
		term: "maldito",
		severity: 2,
		category: "insult",
		wholeMatch: true,
	},
	{
		// "asqueroso" y variantes
		re: /\basqueros[oa][s]?\b/i,
		term: "asqueroso",
		severity: 2,
		category: "insult",
		wholeMatch: true,
	},
  // mama esta presa y de rodilla
  {
    re: /\bmama\s+esta\s+presa\s+y\s+de\s+rodilla\b/i,
    term: "mama esta presa y de rodilla",
    severity: 3,
    category: "insult",
    wholeMatch: true,
  },
];

function detectLocalPatterns(text: string) {
  const spans: { start: number; end: number; term: string; severity: number }[] = [];
  for (const p of LOCAL_PATTERNS) {
    let m: RegExpExecArray | null;
    const re = new RegExp(p.re.source, p.re.flags.replace("g", "") + "g"); // forzar global
    while ((m = re.exec(text)) !== null) {
      const start = m.index;
      const end = m.index + m[0].length;
      spans.push({ start, end, term: p.term, severity: p.severity });
    }
  }
  return spans;
}

// ─────────────────────────────────────────
// Llamada al LLM (items)
// ─────────────────────────────────────────
async function analyzeTextWithLLM(
  text: string,
  minSeverity: 1 | 2 | 3
): Promise<{
  items_all: ItemDet[];
  spans_censored: { start: number; end: number }[];
  has_profanity: boolean;
  max_severity: 1 | 2 | 3 | null;
  word_sensitivities: Array<{ swearWord: string; sensitivity: 1 | 2 | 3; textOriginal: string }>;
}> {
  if (isPureAllowlisted(text)) {
    return { items_all: [], spans_censored: [], has_profanity: false, max_severity: null, word_sensitivities: [] };
  }

  // 0) Patrones locales (censura directa)
  const local = detectLocalPatterns(text)
    .filter((s) => s.severity >= minSeverity)
    .map(({ start, end }) => ({ start, end }));

  // 1) LLM → items (términos)
  const res = await fetch(`${OLLAMA_URL}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      system: SYSTEM_PROMPT,
      prompt: `TEXT:\n${text}`,
      stream: false,
      options: { temperature: 0, top_p: 0.1, top_k: 20, repeat_penalty: 1.1 },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Ollama error: ${res.status} ${res.statusText} ${body}`);
  }

  const data = await res.json();
  const raw = String(data?.response ?? "").trim();
  if (!raw) return { items_all: [], spans_censored: local, has_profanity: local.length > 0, max_severity: null, word_sensitivities: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s >= 0 && e > s) parsed = JSON.parse(raw.slice(s, e + 1));
    else return { items_all: [], spans_censored: local, has_profanity: local.length > 0, max_severity: null, word_sensitivities: [] };
  }

  const ok = ItemsSchema.safeParse(parsed);
  if (!ok.success) return { items_all: [], spans_censored: local, has_profanity: local.length > 0, max_severity: null, word_sensitivities: [] };

  const items = ok.data.items;

  // 2) Buscar términos del LLM en texto y aplicar reglas de severidad + contexto
  const { canon, map } = canonWithMap(text);
  const gathered: { start: number; end: number; term: string }[] = [];
  const keptItems: ItemDet[] = [];

  for (const it of items) {
    if (it.severity < minSeverity) continue;
    const cTerm = termToCanon(it.term);
    const hits = findAllCanonical(cTerm, canon);
    const spans = canonicalToOriginalSpans(hits, map);

    for (const s of spans) {
      const keep = keepAmbiguousByContext(it.term, text, s);
      if (keep) {
        gathered.push({ ...s, term: it.term });
        keptItems.push(it);
      }
    }
  }

  // 3) Unir locales + LLM y normalizar
  const spans_all_sources = [...local, ...gathered.map(({ start, end }) => ({ start, end }))];
  const spans_censored = mergeSpans(sanitizeSpans(spans_all_sources, text));

  const has_after_rules = keptItems.length > 0 || local.length > 0;
  const max = keptItems.length ? (Math.max(...keptItems.map(s => s.severity)) as 1 | 2 | 3) : null;

  // Create word sensitivities array
  const word_sensitivities: Array<{ swearWord: string; sensitivity: 1 | 2 | 3; textOriginal: string }> = [];
  
  // Add LLM detected items that passed context filtering
  for (const item of keptItems) {
    // Find the actual text that was detected in the original text
    const cTerm = termToCanon(item.term);
    const { canon, map } = canonWithMap(text);
    const hits = findAllCanonical(cTerm, canon);
    const spans = canonicalToOriginalSpans(hits, map);
    
    for (const span of spans) {
      const originalText = text.slice(span.start, span.end);
      const censoredText = '*'.repeat(originalText.length);
      word_sensitivities.push({
        swearWord: censoredText,
        sensitivity: item.severity as 1 | 2 | 3,
        textOriginal: originalText
      });
    }
  }
  
  // Add local pattern detections
  const localDetections = detectLocalPatterns(text).filter(s => s.severity >= minSeverity);
  for (const localItem of localDetections) {
    // Find the original text for local patterns
    const pattern = LOCAL_PATTERNS.find(p => p.term === localItem.term);
    if (pattern) {
      const matches = Array.from(text.matchAll(new RegExp(pattern.re.source, pattern.re.flags.replace('g', '') + 'g')));
      for (const match of matches) {
        const censoredText = '*'.repeat(match[0].length);
        word_sensitivities.push({
          swearWord: censoredText,
          sensitivity: localItem.severity as 1 | 2 | 3,
          textOriginal: match[0]
        });
      }
    }
  }

  return { items_all: items, spans_censored, has_profanity: has_after_rules, max_severity: max, word_sensitivities };
}

// ─────────────────────────────────────────
// Recorrido genérico de cualquier estructura
// ─────────────────────────────────────────
async function analyzeAny<T>(input: T, maskChar: string, minSeverity: 1 | 2 | 3): Promise<ProfanityResult<T>> {
  const clone: any =
    typeof structuredClone === "function" ? structuredClone(input) : JSON.parse(JSON.stringify(input));
  let hasAny = false;
  const allWordSensitivities: Array<{ swearWord: string; sensitivity: 1 | 2 | 3; textOriginal: string }> = [];

  async function walk(node: any): Promise<any> {
    if (typeof node === "string") {
      const res = await analyzeTextWithLLM(node, minSeverity);
      // Add word sensitivities from this text analysis
      allWordSensitivities.push(...res.word_sensitivities);
      if (res.has_profanity) hasAny = true;
      return maskBySpans(node, res.spans_censored, maskChar);
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) node[i] = await walk(node[i]);
      return node;
    }
    if (node && isPlainObject(node)) {
      for (const k of Object.keys(node)) node[k] = await walk(node[k]);
      return node;
    }
    return node;
  }

  await walk(clone);

  return { original: input, censored: clone, has_profanity: hasAny, sensitivity: allWordSensitivities };
}

// ─────────────────────────────────────────
// Express
// ─────────────────────────────────────────
const app = express();

// CORS middleware - permite cualquier origen
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-min-severity');
  
  if (req.method === 'OPTIONS') {
    res.sendStatus(200);
  } else {
    next();
  }
});

app.use(express.json({ limit: JSON_LIMIT }));

app.post("/profanity/analyze", async (req, res) => {
  try {
    const minRaw =
      (req.query.minSeverity as string | undefined) ?? (req.headers["x-min-severity"] as string | undefined);
    const min = (Math.min(Math.max(Number(minRaw ?? DEFAULT_MIN_SEVERITY), 1), 3) || DEFAULT_MIN_SEVERITY) as
      | 1
      | 2
      | 3;

    const result = await analyzeAny(req.body, "*", min);
    res.json(result);
  } catch (err: any) {
    console.error(err);
    res.status(500).json({ error: err?.message ?? "Internal error" });
  }
});

const PORT = Number(process.env.PORT ?? 3000);

export const httpApp = app;

if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`🚀 http://localhost:${PORT}/profanity/analyze`);
    console.log(`Model: ${MODEL} | JSON limit: ${JSON_LIMIT} | Default min severity: ${DEFAULT_MIN_SEVERITY}`);
  });
}