import { type TargetLanguageCode, targetLanguageByCode } from "../shared/translation";
import { PersistentQuotaLedger } from "./persistentQuotaLedger";
import { FreeQuotaGovernor, QuotaLimitError } from "./quotaGovernor";

/**
 * Text-only subtitle translation.
 *
 * The caption *timing* is taken from YouTube's own captions on the device, so
 * the model never has to guess timestamps. It only receives short numbered
 * lines and must return the same numbers. A 10 minute video costs a few
 * thousand tokens instead of several hundred thousand for video input.
 */

export type BatchUnit = { id: number; startMs: number; endMs: number; text: string };

export class TextTranslationError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "TextTranslationError";
  }
}

const GENERATE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 400;

const positiveInteger = (name: string, fallback: number) => {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export const modelName = () => process.env.TRANSLATION_MODEL?.trim() || process.env.VIDEO_TRANSLATION_MODEL?.trim() || DEFAULT_MODEL;

/**
 * Provider limits: 15 RPM, 250k TPM, 500 RPD. The defaults keep a safety margin
 * below those numbers and can be changed from the host environment.
 */
const limits = () => ({
  rpm: positiveInteger("GEMINI_RPM", 12),
  tpm: positiveInteger("GEMINI_TPM", 200_000),
  rpd: positiveInteger("GEMINI_RPD", 450),
  tpd: positiveInteger("GEMINI_TPD", 50_000_000),
});

type Governor = Pick<PersistentQuotaLedger, "reserveAtomic" | "settle" | "release"> & { openCircuit?: (ms: number) => Promise<void> };
let governor: Governor | null = null;
const getGovernor = (): Governor => {
  if (governor) return governor;
  // Shared across restarts when a database exists; in-memory otherwise.
  governor = process.env.DATABASE_URL
    ? new PersistentQuotaLedger(`text-translation:${modelName()}`, limits())
    : (new FreeQuotaGovernor(limits()) as unknown as Governor);
  return governor;
};

const cache = new Map<string, { expiresAt: number; value: Map<number, string> }>();
const inflight = new Map<string, Promise<Map<number, string>>>();

const hash = (value: string) => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
};

const SYSTEM_PROMPT = (language: string) =>
  [
    "You are a professional subtitle translator.",
    `Translate every numbered line into ${language}.`,
    "The lines are consecutive pieces of one speaker's speech. A sentence can continue in the next line, so use the surrounding lines for meaning, but keep each translation in its own line and never move words between lines more than grammar requires.",
    "Each translation must read naturally on a phone screen and stay close in length to its source line because it is shown only while that line is spoken.",
    "The source may be automatic captions: silently fix obvious recognition mistakes using context. Keep names, numbers and technical terms accurate.",
    "Never add explanations, notes, quotation marks or line numbers inside the text. If a line is only noise such as [Music] or applause, return an empty string for it.",
    'Return JSON only, in the form {"t":[{"i":<number>,"x":"<translation>"}]} with exactly one item for every input number.',
  ].join("\n");

const responseSchema = {
  type: "OBJECT",
  properties: {
    t: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { i: { type: "INTEGER" }, x: { type: "STRING" } },
        required: ["i", "x"],
      },
    },
  },
  required: ["t"],
} as const;

const cleanText = (value: string) => value.replace(/\s+/g, " ").trim();

export const parseBatchResponse = (raw: string): Map<number, string> => {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) throw new TextTranslationError("The translation response could not be parsed.");
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      throw new TextTranslationError("The translation response could not be parsed.");
    }
  }
  const list = (parsed as { t?: unknown })?.t;
  if (!Array.isArray(list)) throw new TextTranslationError("The translation response had no lines.");
  const out = new Map<number, string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const { i, x } = item as { i?: unknown; x?: unknown };
    if (typeof i === "number" && Number.isInteger(i) && typeof x === "string") out.set(i, cleanText(x));
  }
  return out;
};

const estimateTokens = (inputChars: number, outputChars: number) => Math.ceil(inputChars / 2.2) + Math.ceil(outputChars / 1.6) + 300;

const retryAfterMs = (value: string | null) => {
  if (!value) return 5_000;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1_000) : 5_000;
};

const callModel = async (
  apiKey: string,
  languageLabel: string,
  units: BatchUnit[],
  before: string[],
  after: string[]
): Promise<Map<number, string>> => {
  const lines = (list: string[]) => list.map(text => `- ${text}`).join("\n");
  const body = [
    before.length ? `Context before (do not translate):\n${lines(before)}\n` : "",
    "Translate these lines:",
    units.map(unit => `${unit.id}|${cleanText(unit.text)}`).join("\n"),
    after.length ? `\nContext after (do not translate):\n${lines(after)}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const inputChars = body.length + SYSTEM_PROMPT(languageLabel).length;
  const sourceChars = units.reduce((sum, unit) => sum + unit.text.length, 0);
  const maxOutputTokens = Math.min(8_192, Math.max(1_024, Math.ceil(sourceChars / 1.2) + units.length * 12));
  const estimated = estimateTokens(inputChars, sourceChars * 2);

  const gov = getGovernor();
  let reservation;
  try {
    reservation = await gov.reserveAtomic(estimated, { priority: "interactive", kind: "text" });
  } catch (error) {
    if (error instanceof QuotaLimitError) {
      const daily = error.dimension === "RPD" || error.dimension === "TPD";
      throw new TextTranslationError(
        daily ? "The daily free limit has been reached." : "The translation queue is busy.",
        daily ? 429 : 503,
        daily ? undefined : 10_000
      );
    }
    throw new TextTranslationError("The usage limiter is unavailable, so nothing was sent.", 503, 15_000);
  }

  const thinking = process.env.TRANSLATION_THINKING_LEVEL?.trim();
  let response: Response;
  try {
    response = await fetch(`${GENERATE_URL}/${encodeURIComponent(modelName())}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT(languageLabel) }] },
        contents: [{ role: "user", parts: [{ text: body }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens,
          responseMimeType: "application/json",
          responseSchema,
          ...(thinking ? { thinkingConfig: { thinkingLevel: thinking } } : {}),
        },
      }),
    });
  } catch {
    await gov.release(reservation as never).catch(() => undefined);
    throw new TextTranslationError("Could not reach the translation service.", 502, 5_000);
  }

  if (response.status === 429) {
    const wait = retryAfterMs(response.headers.get("retry-after"));
    await gov.openCircuit?.(wait).catch(() => undefined);
    // The provider may have counted it: keep the reservation counted.
    throw new TextTranslationError("The translation queue is busy.", 503, wait);
  }
  if (response.status === 401 || response.status === 403) {
    await gov.release(reservation as never).catch(() => undefined);
    throw new TextTranslationError("The server key is missing or invalid.", 500);
  }
  if (!response.ok) {
    await gov.settle(reservation as never, undefined).catch(() => undefined);
    throw new TextTranslationError("The translation service is temporarily unavailable.", 502, 5_000);
  }

  const payload = (await response.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
    usageMetadata?: { totalTokenCount?: number };
  };
  await gov.settle(reservation as never, payload.usageMetadata?.totalTokenCount).catch(() => undefined);

  const text = (payload.candidates?.[0]?.content?.parts ?? []).map(part => part.text ?? "").join("");
  if (!text.trim()) throw new TextTranslationError("The translation service returned an empty answer.");
  return parseBatchResponse(text);
};

export const translateBatch = async ({
  videoId,
  targetLanguage,
  units,
  before = [],
  after = [],
}: {
  videoId: string;
  targetLanguage: TargetLanguageCode;
  units: BatchUnit[];
  before?: string[];
  after?: string[];
}): Promise<{ translations: Map<number, string>; cached: boolean }> => {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new TextTranslationError("GEMINI_API_KEY is not set on the server.", 500);

  const language = targetLanguageByCode(targetLanguage);
  const key = `${videoId}:${targetLanguage}:${modelName()}:${hash(units.map(unit => `${unit.id}|${unit.text}`).join("\n"))}`;
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return { translations: hit.value, cached: true };
  const pending = inflight.get(key);
  if (pending) return { translations: await pending, cached: true };

  const job = (async () => {
    let result = await callModel(apiKey, language.label, units, before, after);
    const missing = units.filter(unit => !result.has(unit.id));
    if (missing.length > 0 && missing.length < units.length) {
      // One focused retry for the lines the model skipped.
      const second = await callModel(apiKey, language.label, missing, [], []);
      for (const [id, text] of Array.from(second)) result.set(id, text);
    } else if (missing.length === units.length) {
      throw new TextTranslationError("The translation did not keep the line numbers. Please retry.", 502, 3_000);
    }
    return result;
  })();

  inflight.set(key, job);
  try {
    const value = await job;
    if (units.every(unit => value.has(unit.id))) {
      cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
      if (cache.size > MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest) cache.delete(oldest);
      }
    }
    return { translations: value, cached: false };
  } finally {
    inflight.delete(key);
  }
};
