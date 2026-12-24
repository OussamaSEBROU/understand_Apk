import type { Express, Request, Response } from "express";
import { TRANSLATION_LANGUAGES, UNITS_PER_BATCH, type TargetLanguageCode } from "../shared/translation";
import { type BatchUnit, modelName, TextTranslationError, translateBatch } from "./textTranslation";
import { extractYoutubeVideoId } from "./videoTranslation";

/**
 * Routes used by the app:
 *   POST /api/translate-batch  numbered source lines in, numbered translations out
 *   GET  /api/captions         fallback caption download from the server
 *
 * Optional protection: set APP_ACCESS_KEY on the server and VITE_APP_KEY when
 * building the app; every request must then carry the same x-app-key header.
 */

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = Number(process.env.API_MAX_PER_MINUTE) > 0 ? Number(process.env.API_MAX_PER_MINUTE) : 90;
const windows = new Map<string, { count: number; resetAt: number }>();

const guard = (request: Request, response: Response): boolean => {
  const required = process.env.APP_ACCESS_KEY?.trim();
  if (required && request.get("x-app-key") !== required) {
    response.status(401).json({ error: "Not authorized." });
    return false;
  }
  const now = Date.now();
  const key = request.ip || "unknown";
  const active = windows.get(key);
  const current = !active || active.resetAt <= now ? { count: 0, resetAt: now + WINDOW_MS } : active;
  current.count += 1;
  windows.set(key, current);
  if (windows.size > 5_000) windows.clear();
  if (current.count > MAX_PER_WINDOW) {
    response.setHeader("Retry-After", Math.ceil((current.resetAt - now) / 1_000));
    response.status(429).json({ error: "Too many requests.", retryAfterMs: current.resetAt - now });
    return false;
  }
  return true;
};

const sanitizeUnits = (value: unknown): BatchUnit[] | null => {
  if (!Array.isArray(value) || value.length === 0 || value.length > UNITS_PER_BATCH + 15) return null;
  const units: BatchUnit[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { id, startMs, endMs, text } = item as Record<string, unknown>;
    if (typeof id !== "number" || !Number.isInteger(id) || typeof text !== "string") return null;
    const clean = text.replace(/\s+/g, " ").trim().slice(0, 400);
    if (!clean) continue;
    units.push({
      id,
      startMs: typeof startMs === "number" ? startMs : 0,
      endMs: typeof endMs === "number" ? endMs : 0,
      text: clean,
    });
  }
  return units;
};

const sanitizeContext = (value: unknown): string[] =>
  Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .slice(0, 6)
        .map(item => item.replace(/\s+/g, " ").trim().slice(0, 300))
        .filter(Boolean)
    : [];

type TranscriptItem = { text: string; offset: number; duration: number; lang?: string };

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
};

export function registerTranslateRoutes(app: Express) {
  app.post("/api/translate-batch", async (request: Request, response: Response) => {
    if (!guard(request, response)) return;

    const { videoId: rawVideoId, targetLanguage, units: rawUnits, before, after } = (request.body ?? {}) as Record<string, unknown>;
    if (typeof targetLanguage !== "string" || !TRANSLATION_LANGUAGES.some(language => language.code === targetLanguage)) {
      return response.status(400).json({ error: "Unsupported target language." });
    }
    let videoId: string;
    try {
      videoId = extractYoutubeVideoId(typeof rawVideoId === "string" ? rawVideoId : "");
    } catch {
      return response.status(400).json({ error: "Invalid video id." });
    }
    const units = sanitizeUnits(rawUnits);
    if (!units) return response.status(400).json({ error: "Invalid lines." });
    if (units.length === 0) return response.json({ translations: [], cached: true });

    try {
      const result = await translateBatch({
        videoId,
        targetLanguage: targetLanguage as TargetLanguageCode,
        units,
        before: sanitizeContext(before),
        after: sanitizeContext(after),
      });
      response.json({
        translations: units.map(unit => ({ id: unit.id, text: result.translations.get(unit.id) ?? "" })),
        cached: result.cached,
      });
    } catch (error) {
      if (error instanceof TextTranslationError) {
        if (error.retryAfterMs) response.setHeader("Retry-After", Math.ceil(error.retryAfterMs / 1_000));
        return response.status(error.status).json({
          error: error.message,
          retryAfterMs: error.retryAfterMs,
          daily: error.status === 429,
        });
      }
      response.status(500).json({ error: "Unexpected server error." });
    }
  });

  // Fallback only: the app normally downloads captions on the phone itself.
  app.get("/api/captions", async (request: Request, response: Response) => {
    if (!guard(request, response)) return;
    let videoId: string;
    try {
      videoId = extractYoutubeVideoId(typeof request.query.videoId === "string" ? request.query.videoId : "");
    } catch {
      return response.status(400).json({ error: "Invalid video id." });
    }
    try {
      const { YoutubeTranscript } = (await import("youtube-transcript")) as unknown as {
        YoutubeTranscript: { fetchTranscript: (id: string) => Promise<TranscriptItem[]> };
      };
      const items = await YoutubeTranscript.fetchTranscript(videoId);
      if (!items?.length) return response.status(404).json({ error: "No captions." });
      // Some versions report seconds, others milliseconds.
      const scale = median(items.map(item => item.duration)) < 100 ? 1_000 : 1;
      response.json({
        language: items[0]?.lang ?? "",
        cues: items
          .map(item => ({
            startMs: Math.round(item.offset * scale),
            endMs: Math.round((item.offset + item.duration) * scale),
            text: String(item.text ?? "")
              .replace(/&amp;#39;|&#39;/g, "'")
              .replace(/&amp;/g, "&")
              .replace(/\s+/g, " ")
              .trim(),
          }))
          .filter(cue => cue.text),
      });
    } catch {
      response.status(404).json({ error: "No captions available from the server." });
    }
  });

  app.get("/api/info", (_request, response) => {
    response.json({ ok: true, model: modelName(), unitsPerBatch: UNITS_PER_BATCH });
  });
}
