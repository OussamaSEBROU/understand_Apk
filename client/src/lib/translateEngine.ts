import { type CaptionUnit, type SubtitleCue, type TargetLanguageCode, UNITS_PER_BATCH } from "../../../shared/translation";
import { apiHeaders, apiUrl } from "./api";
import { displayEndMs } from "./subtitleUnits";

export type EngineStatus = "running" | "complete" | "daily" | "failed";

export type EngineOptions = {
  videoId: string;
  targetLanguage: TargetLanguageCode;
  units: CaptionUnit[];
  /** Current playback position, so the part being watched is translated first. */
  getPlayheadMs: () => number;
  onCues: (cues: SubtitleCue[], done: number, total: number) => void;
  onStatus: (status: EngineStatus) => void;
  signal: AbortSignal;
  /** Concurrent requests. Kept low to respect the free-tier per-minute limit. */
  concurrency?: number;
};

type Batch = { index: number; units: CaptionUnit[] };

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

/** Combines units with their translations. Timing always comes from the units. */
export const buildCues = (units: CaptionUnit[], translations: Map<number, string>): SubtitleCue[] => {
  const cues: SubtitleCue[] = [];
  units.forEach((unit, index) => {
    const translated = translations.get(unit.id);
    if (!translated) return;
    const next = units[index + 1];
    cues.push({
      id: cues.length,
      startMs: unit.startMs,
      endMs: displayEndMs(unit, translated, next?.startMs),
      source: unit.text,
      translated,
    });
  });
  return cues;
};

export const splitIntoBatches = (units: CaptionUnit[]): Batch[] => {
  const batches: Batch[] = [];
  for (let i = 0; i < units.length; i += UNITS_PER_BATCH) {
    batches.push({ index: batches.length, units: units.slice(i, i + UNITS_PER_BATCH) });
  }
  return batches;
};

/** Which pending batch to translate next: the one being watched, then the ones after it, then earlier ones. */
export const pickNextBatch = (batches: Batch[], pending: Set<number>, playheadMs: number): Batch | null => {
  const open = batches.filter(batch => pending.has(batch.index));
  if (open.length === 0) return null;
  const containing = batches.findIndex(batch => batch.units[batch.units.length - 1].endMs >= playheadMs);
  const anchor = containing < 0 ? batches.length - 1 : containing;
  return (
    open.find(batch => batch.index >= anchor) ?? open[open.length - 1]
  );
};

class DailyLimitError extends Error {}

const requestBatch = async (
  options: EngineOptions,
  batches: Batch[],
  batch: Batch
): Promise<{ id: number; text: string }[]> => {
  const before = batch.index > 0 ? batches[batch.index - 1].units.slice(-3).map(unit => unit.text) : [];
  const after = batches[batch.index + 1]?.units.slice(0, 2).map(unit => unit.text) ?? [];

  for (let attempt = 0; attempt < 7; attempt++) {
    if (options.signal.aborted) return [];
    try {
      const response = await fetch(apiUrl("/api/translate-batch"), {
        method: "POST",
        signal: options.signal,
        headers: apiHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          videoId: options.videoId,
          targetLanguage: options.targetLanguage,
          units: batch.units,
          before,
          after,
        }),
      });
      if (response.ok) {
        const data = (await response.json()) as { translations?: { id: number; text: string }[] };
        return data.translations ?? [];
      }
      const info = (await response.json().catch(() => ({}))) as { retryAfterMs?: number; daily?: boolean };
      if (response.status === 429 && info.daily) throw new DailyLimitError();
      if (response.status === 400 || response.status === 401 || response.status === 500) throw new Error("fatal");
      const wait = Math.min(30_000, Math.max(2_000, info.retryAfterMs ?? 2_000 * 2 ** attempt));
      await sleep(wait + Math.random() * 500, options.signal);
    } catch (error) {
      if (error instanceof DailyLimitError || (error instanceof Error && error.message === "fatal")) throw error;
      if (options.signal.aborted) return [];
      await sleep(1_500 * 2 ** attempt, options.signal); // network error or cold server
    }
  }
  throw new Error("gave-up");
};

export const runTranslation = async (options: EngineOptions) => {
  const batches = splitIntoBatches(options.units);
  const pending = new Set(batches.map(batch => batch.index));
  const translations = new Map<number, string>();
  const failed = new Set<number>();
  const state: { status: EngineStatus } = { status: "running" };
  options.onStatus("running");

  const publish = () => options.onCues(buildCues(options.units, translations), batches.length - pending.size, batches.length);

  const worker = async () => {
    while (!options.signal.aborted && state.status === "running") {
      const batch = pickNextBatch(batches, pending, options.getPlayheadMs());
      if (!batch) return;
      pending.delete(batch.index);
      try {
        const result = await requestBatch(options, batches, batch);
        if (options.signal.aborted) return;
        for (const item of result) if (item.text) translations.set(item.id, item.text);
        publish();
      } catch (error) {
        if (error instanceof DailyLimitError) {
          state.status = "daily";
          return;
        }
        failed.add(batch.index);
      }
    }
  };

  await Promise.all(Array.from({ length: options.concurrency ?? 2 }, worker));
  if (options.signal.aborted) return;

  if (state.status === "daily") options.onStatus("daily");
  else if (failed.size > 0) options.onStatus("failed");
  else options.onStatus("complete");
  publish();
};
