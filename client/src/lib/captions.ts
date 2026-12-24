import type { CaptionUnit } from "../../../shared/translation";
import { apiHeaders, apiUrl } from "./api";
import { cleanCaptionText, cuesToUnits, wordsToUnits, type TimedCue, type TimedWord } from "./subtitleUnits";

/**
 * Downloads the video's own captions on the phone (so the request comes from
 * the user's connection, like the YouTube app itself) and converts them into
 * timed units. Order of attempts:
 *   1. YouTube player endpoint (Android client)   - works inside the app
 *   2. The watch page                              - works inside the app
 *   3. Our server                                  - works in a normal browser
 */

export class NoCaptionsError extends Error {
  constructor() {
    super("no-captions");
    this.name = "NoCaptionsError";
  }
}

export type CaptionTrack = { baseUrl: string; languageCode: string; kind?: string; name?: string };

export type CaptionResult = {
  units: CaptionUnit[];
  sourceLanguage: string;
  /** True when the track is already in the requested language (human made). */
  alreadyInTarget: boolean;
  origin: "manual" | "auto" | "server";
};

const INNERTUBE_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const ANDROID_VERSION = "20.10.38";

const withTimeout = async <T>(task: (signal: AbortSignal) => Promise<T>, ms: number, outer?: AbortSignal): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const relay = () => controller.abort();
  outer?.addEventListener("abort", relay);
  try {
    return await task(controller.signal);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", relay);
  }
};

const tracksFromInnertube = async (videoId: string, signal?: AbortSignal): Promise<CaptionTrack[]> =>
  withTimeout(async inner => {
    const response = await fetch(`https://www.youtube.com/youtubei/v1/player?prettyPrint=false&key=${INNERTUBE_KEY}`, {
      method: "POST",
      signal: inner,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": `com.google.android.youtube/${ANDROID_VERSION} (Linux; U; Android 14) gzip`,
        "X-YouTube-Client-Name": "3",
        "X-YouTube-Client-Version": ANDROID_VERSION,
      },
      body: JSON.stringify({
        context: { client: { clientName: "ANDROID", clientVersion: ANDROID_VERSION, androidSdkVersion: 34, hl: "en", gl: "US" } },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
    });
    if (!response.ok) throw new Error(`player ${response.status}`);
    const data = (await response.json()) as {
      captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: CaptionTrack[] } };
    };
    return data.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  }, 12_000, signal);

const tracksFromWatchPage = async (videoId: string, signal?: AbortSignal): Promise<CaptionTrack[]> =>
  withTimeout(async inner => {
    const response = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, { signal: inner });
    if (!response.ok) throw new Error(`watch ${response.status}`);
    const html = await response.text();
    const marker = '"captionTracks":';
    const at = html.indexOf(marker);
    if (at < 0) return [];
    const start = html.indexOf("[", at);
    let depth = 0;
    for (let i = start; i < html.length; i++) {
      if (html[i] === "[") depth++;
      else if (html[i] === "]" && --depth === 0) return JSON.parse(html.slice(start, i + 1)) as CaptionTrack[];
    }
    return [];
  }, 15_000, signal);

/** Prefer a human track that is not the target language; fall back to automatic captions. */
export const pickTrack = (tracks: CaptionTrack[], targetLanguage: string) => {
  const lang = (track: CaptionTrack) => track.languageCode.toLowerCase().split("-")[0];
  const manual = tracks.filter(track => track.kind !== "asr");
  const auto = tracks.filter(track => track.kind === "asr");
  const direct = manual.find(track => lang(track) === targetLanguage);
  const source = manual.find(track => lang(track) !== targetLanguage) ?? auto[0] ?? manual[0];
  return { direct, source };
};

type Json3 = {
  events?: { tStartMs?: number; dDurationMs?: number; segs?: { utf8?: string; tOffsetMs?: number }[] }[];
};

export const parseJson3 = (data: Json3, asr: boolean): CaptionUnit[] => {
  const events = (data.events ?? []).filter(event => event.segs?.length);
  const hasOffsets = events.some(event => (event.segs?.length ?? 0) > 1 && event.segs?.some(seg => typeof seg.tOffsetMs === "number"));

  if (asr || hasOffsets) {
    const words: TimedWord[] = [];
    for (const event of events) {
      const base = event.tStartMs ?? 0;
      for (const seg of event.segs ?? []) {
        const text = (seg.utf8 ?? "").trim();
        if (text) words.push({ startMs: base + (seg.tOffsetMs ?? 0), text });
      }
    }
    return wordsToUnits(words);
  }

  const cues: TimedCue[] = events.flatMap(event => {
    const text = cleanCaptionText((event.segs ?? []).map(seg => seg.utf8 ?? "").join(""));
    const startMs = event.tStartMs ?? 0;
    return text ? [{ startMs, endMs: startMs + (event.dDurationMs ?? 2_000), text }] : [];
  });
  return cuesToUnits(cues);
};

/** Older XML formats (kept as a safety net when json3 is refused). */
export const parseXmlCaptions = (xml: string): CaptionUnit[] => {
  const cues: TimedCue[] = [];
  const legacy = /<text start="([\d.]+)"(?: dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
  for (let m = legacy.exec(xml); m; m = legacy.exec(xml)) {
    const startMs = Math.round(Number(m[1]) * 1000);
    cues.push({ startMs, endMs: startMs + Math.round(Number(m[2] ?? 2) * 1000), text: m[3].replace(/<[^>]+>/g, "") });
  }
  if (cues.length === 0) {
    const modern = /<p t="(\d+)"(?: d="(\d+)")?[^>]*>([\s\S]*?)<\/p>/g;
    for (let m = modern.exec(xml); m; m = modern.exec(xml)) {
      const startMs = Number(m[1]);
      cues.push({ startMs, endMs: startMs + Number(m[2] ?? 2000), text: m[3].replace(/<[^>]+>/g, "") });
    }
  }
  return cuesToUnits(cues);
};

const downloadTrack = async (track: CaptionTrack, signal?: AbortSignal): Promise<CaptionUnit[]> => {
  const asr = track.kind === "asr";
  const url = track.baseUrl.replace(/&fmt=[^&]*/, "");
  const json = await withTimeout(async inner => {
    const response = await fetch(`${url}&fmt=json3`, { signal: inner });
    const body = await response.text();
    return response.ok && body.trim().startsWith("{") ? (JSON.parse(body) as Json3) : null;
  }, 15_000, signal).catch(() => null);
  if (json) {
    const units = parseJson3(json, asr);
    if (units.length > 0) return units;
  }
  const xml = await withTimeout(async inner => (await fetch(url, { signal: inner })).text(), 15_000, signal);
  return parseXmlCaptions(xml);
};

const fromServer = async (videoId: string, signal?: AbortSignal): Promise<CaptionResult> => {
  const response = await withTimeout(inner => fetch(apiUrl(`/api/captions?videoId=${videoId}`), { signal: inner, headers: apiHeaders() }), 30_000, signal);
  if (!response.ok) throw new NoCaptionsError();
  const data = (await response.json()) as { language?: string; cues?: TimedCue[] };
  const units = cuesToUnits(data.cues ?? []);
  if (units.length === 0) throw new NoCaptionsError();
  return { units, sourceLanguage: data.language ?? "", alreadyInTarget: false, origin: "server" };
};

export const fetchCaptionUnits = async (videoId: string, targetLanguage: string, signal?: AbortSignal): Promise<CaptionResult> => {
  let tracks: CaptionTrack[] = [];
  for (const attempt of [tracksFromInnertube, tracksFromWatchPage]) {
    try {
      tracks = await attempt(videoId, signal);
      if (tracks.length > 0) break;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }

  if (tracks.length > 0) {
    const { direct, source } = pickTrack(tracks, targetLanguage);
    for (const [track, alreadyInTarget] of [
      [direct, true],
      [source, false],
    ] as const) {
      if (!track) continue;
      try {
        const units = await downloadTrack(track, signal);
        if (units.length > 0) {
          return {
            units,
            sourceLanguage: track.languageCode,
            alreadyInTarget,
            origin: track.kind === "asr" ? "auto" : "manual",
          };
        }
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    }
  }

  return fromServer(videoId, signal);
};
