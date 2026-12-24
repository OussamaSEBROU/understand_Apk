import type { SubtitleCue } from "../../../shared/translation";

/** Finished translations are kept on the phone: reopening a video costs nothing. */
const PREFIX = "understand:cues:v2:";
const INDEX_KEY = "understand:cues:index";
const MAX_VIDEOS = 25;

type Stored = { at: number; complete: boolean; cues: [number, number, string, string][] };

export const loadCachedCues = (videoId: string, language: string): { cues: SubtitleCue[]; complete: boolean } | null => {
  try {
    const raw = localStorage.getItem(`${PREFIX}${videoId}:${language}`);
    if (!raw) return null;
    const stored = JSON.parse(raw) as Stored;
    return {
      complete: stored.complete,
      cues: stored.cues.map(([startMs, endMs, translated, source], id) => ({ id, startMs, endMs, translated, source })),
    };
  } catch {
    return null;
  }
};

export const saveCachedCues = (videoId: string, language: string, cues: SubtitleCue[], complete: boolean) => {
  try {
    const key = `${PREFIX}${videoId}:${language}`;
    const payload: Stored = { at: Date.now(), complete, cues: cues.map(cue => [cue.startMs, cue.endMs, cue.translated, cue.source]) };
    localStorage.setItem(key, JSON.stringify(payload));
    const index: string[] = JSON.parse(localStorage.getItem(INDEX_KEY) ?? "[]");
    const next = [key, ...index.filter(item => item !== key)];
    for (const old of next.splice(MAX_VIDEOS)) localStorage.removeItem(old);
    localStorage.setItem(INDEX_KEY, JSON.stringify(next));
  } catch {
    // Storage full or unavailable: translation still works, it is just not kept.
  }
};
