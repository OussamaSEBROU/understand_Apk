import type { CaptionUnit } from "../../../shared/translation";

/**
 * Turns raw caption material into short, speech-aligned units.
 *
 * Sync principle: every unit keeps the start/end that YouTube measured on the
 * real audio (word level for automatic captions). The translation only fills
 * in the text, so it can never drift from the speech.
 */

export type TimedWord = { startMs: number; text: string };
export type TimedCue = { startMs: number; endMs: number; text: string };

const MAX_CHARS = 78;
const MAX_UNIT_MS = 5_500;
const PAUSE_BREAK_MS = 650;
const MIN_UNIT_MS = 700;
const MIN_UNIT_CHARS = 12;

const SENTENCE_END = /[.!?…؟。！？]["'”’)\]]?$/;
const SOFT_BREAK = /[,;:،؛]["'”’)\]]?$/;

export const decodeEntities = (value: string) =>
  value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));

export const cleanCaptionText = (value: string) =>
  decodeEntities(decodeEntities(value))
    .replace(/\[\s*(music|applause|laughter|موسيقى|تصفيق)\s*\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

const estimateSpeechMs = (text: string) => Math.min(5_000, Math.max(500, text.length * 65));

type Draft = { startMs: number; endMs: number; text: string };

const finishDrafts = (drafts: Draft[]): CaptionUnit[] => {
  // Merge fragments that are too short to read into the following phrase.
  const merged: Draft[] = [];
  for (const draft of drafts) {
    const previous = merged[merged.length - 1];
    const tooShort = previous && (previous.endMs - previous.startMs < MIN_UNIT_MS || previous.text.length < MIN_UNIT_CHARS);
    const close = previous && draft.startMs - previous.endMs < 400;
    const fits = previous && previous.text.length + draft.text.length + 1 <= MAX_CHARS + 20 && draft.endMs - previous.startMs <= MAX_UNIT_MS + 1_500;
    if (previous && tooShort && close && fits && !SENTENCE_END.test(previous.text)) {
      previous.text = `${previous.text} ${draft.text}`;
      previous.endMs = draft.endMs;
    } else {
      merged.push({ ...draft });
    }
  }

  // Units never overlap: an end is cut at the next start.
  return merged
    .filter(item => item.text)
    .map((item, index, all) => {
      const next = all[index + 1];
      const endMs = next ? Math.min(item.endMs, Math.max(item.startMs + 300, next.startMs)) : item.endMs;
      return { id: index, startMs: Math.max(0, Math.round(item.startMs)), endMs: Math.round(Math.max(endMs, item.startMs + 300)), text: item.text };
    });
};

/** Word-level material (automatic captions). */
export const wordsToUnits = (input: TimedWord[]): CaptionUnit[] => {
  const words = input
    .map(word => ({ startMs: word.startMs, text: cleanCaptionText(word.text) }))
    .filter(word => word.text)
    .sort((a, b) => a.startMs - b.startMs);

  // Rolling captions can repeat a word at the same instant.
  const unique = words.filter((word, index) => {
    const previous = words[index - 1];
    return !(previous && previous.text === word.text && Math.abs(previous.startMs - word.startMs) < 60);
  });

  const drafts: Draft[] = [];
  let buffer: TimedWord[] = [];

  const flush = (count = buffer.length, nextStart?: number) => {
    const taken = buffer.slice(0, count);
    if (taken.length === 0) return;
    buffer = buffer.slice(count);
    const text = taken.map(word => word.text).join(" ");
    const startMs = taken[0].startMs;
    const following = buffer[0]?.startMs ?? nextStart;
    const spoken = taken[taken.length - 1].startMs + Math.min(900, estimateSpeechMs(taken[taken.length - 1].text));
    const endMs = following !== undefined ? Math.min(Math.max(spoken, startMs + 400), following) : spoken;
    drafts.push({ startMs, endMs, text });
  };

  const bufferChars = () => buffer.reduce((sum, word) => sum + word.text.length + 1, 0);

  unique.forEach((word, index) => {
    buffer.push(word);
    const next = unique[index + 1];
    const gap = next ? next.startMs - word.startMs : Infinity;
    const lastTextEnd = SENTENCE_END.test(word.text);
    const duration = word.startMs - buffer[0].startMs;

    if (lastTextEnd && bufferChars() >= 24) return flush(buffer.length, next?.startMs);
    if (gap > PAUSE_BREAK_MS + estimateSpeechMs(word.text) && bufferChars() >= 8) return flush(buffer.length, next?.startMs);
    if (bufferChars() >= MAX_CHARS || duration >= MAX_UNIT_MS) {
      // Prefer a natural comma break in the second half of the buffer.
      let cut = buffer.length;
      for (let i = buffer.length - 1; i >= Math.floor(buffer.length * 0.4); i--) {
        if (SOFT_BREAK.test(buffer[i].text)) {
          cut = i + 1;
          break;
        }
      }
      flush(cut, next?.startMs);
    }
  });
  flush();

  return finishDrafts(drafts);
};

const splitLongCue = (cue: TimedCue): Draft[] => {
  const text = cleanCaptionText(cue.text);
  if (!text) return [];
  const duration = Math.max(300, cue.endMs - cue.startMs);
  if (text.length <= MAX_CHARS && duration <= MAX_UNIT_MS) return [{ startMs: cue.startMs, endMs: cue.endMs, text }];

  // Split at sentence/comma boundaries, then spread time by character share.
  const pieces: string[] = [];
  let current = "";
  for (const word of text.split(" ")) {
    current = current ? `${current} ${word}` : word;
    const hard = SENTENCE_END.test(word) && current.length >= 24;
    const soft = SOFT_BREAK.test(word) && current.length >= MAX_CHARS * 0.6;
    if (hard || soft || current.length >= MAX_CHARS) {
      pieces.push(current);
      current = "";
    }
  }
  if (current) pieces.push(current);

  const total = pieces.reduce((sum, piece) => sum + piece.length, 0) || 1;
  let cursor = cue.startMs;
  return pieces.map(piece => {
    const share = Math.round((duration * piece.length) / total);
    const draft = { startMs: cursor, endMs: cursor + share, text: piece };
    cursor += share;
    return draft;
  });
};

/** Cue-level material (manual captions, SRT/VTT files, server fallback). */
export const cuesToUnits = (cues: TimedCue[]): CaptionUnit[] =>
  finishDrafts(
    [...cues]
      .sort((a, b) => a.startMs - b.startMs)
      .flatMap(splitLongCue)
  );

/** Time a translated line should stay on screen, bounded by the next line. */
export const displayEndMs = (unit: CaptionUnit, translated: string, nextStartMs?: number) => {
  const reading = Math.min(7_000, Math.max(1_200, 900 + translated.length * 55));
  const wanted = Math.max(unit.endMs + 150, unit.startMs + reading);
  return nextStartMs !== undefined ? Math.max(unit.endMs, Math.min(wanted, nextStartMs - 20)) : wanted;
};
