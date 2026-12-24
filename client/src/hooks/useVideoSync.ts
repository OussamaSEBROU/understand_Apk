import { useEffect, useRef, useState, type RefObject } from "react";
import type { SubtitleCue } from "../../../shared/translation";

type PlayerTimeSource = {
  getCurrentTime: () => number;
  getPlayerState?: () => number;
  getPlaybackRate?: () => number;
};

export const findActiveCue = (cues: SubtitleCue[], timeMs: number) => {
  let left = 0;
  let right = cues.length - 1;

  while (left <= right) {
    const middle = Math.floor((left + right) / 2);
    const cue = cues[middle];
    if (timeMs < cue.startMs) right = middle - 1;
    else if (timeMs >= cue.endMs) left = middle + 1;
    else return cue;
  }
  return null;
};

export type ClockAnchor = { mediaSec: number; atMs: number };

/** YouTube reports time in coarse steps (about 4 per second). */
const MAX_INTERPOLATION_SEC = 0.6;

/**
 * Smooth media clock: between two player readings the time is advanced with the
 * device clock at the playback speed, so a subtitle changes on the exact frame
 * instead of waiting for the next coarse reading.
 */
export const estimateMediaTime = (anchor: ClockAnchor, nowMs: number, rate: number, playing: boolean) => {
  if (!playing) return anchor.mediaSec;
  const elapsed = Math.min(MAX_INTERPOLATION_SEC, Math.max(0, (nowMs - anchor.atMs) / 1_000));
  return anchor.mediaSec + elapsed * rate;
};

export const DEFAULT_LEAD_MS = 150;

type SyncOptions = {
  /** User calibration. Positive = subtitles appear later. */
  offsetMs?: number;
  /** Subtitles appear slightly before the speech, which reads more naturally. */
  leadMs?: number;
};

/** Synchronizes the subtitle overlay to the official player clock every frame. */
export function useVideoSync(playerRef: RefObject<PlayerTimeSource | null>, cues: SubtitleCue[], options: SyncOptions = {}) {
  const [activeCue, setActiveCue] = useState<SubtitleCue | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    if (cues.length === 0) {
      setActiveCue(null);
      return;
    }

    let frame = 0;
    let lastCueId: number | null = null;
    let anchor: ClockAnchor | null = null;

    const tick = (now: number) => {
      const player = playerRef.current;
      const reported = player?.getCurrentTime();
      if (player && typeof reported === "number" && Number.isFinite(reported)) {
        if (!anchor || reported !== anchor.mediaSec) anchor = { mediaSec: reported, atMs: now };
        const state = player.getPlayerState?.();
        const playing = state === undefined || state === 1;
        const rate = player.getPlaybackRate?.() ?? 1;
        const { offsetMs = 0, leadMs = DEFAULT_LEAD_MS } = optionsRef.current;
        const mediaMs = estimateMediaTime(anchor, now, rate, playing) * 1_000 + leadMs - offsetMs;
        const cue = findActiveCue(cues, Math.round(mediaMs));
        if (cue?.id !== lastCueId) {
          lastCueId = cue?.id ?? null;
          setActiveCue(cue);
        }
      }
      frame = window.requestAnimationFrame(tick);
    };

    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [cues, playerRef]);

  return activeCue;
}
