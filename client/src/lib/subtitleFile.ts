import { cuesToUnits, type TimedCue } from "./subtitleUnits";

const parseClock = (value: string) => {
  const match = value.trim().replace(",", ".").match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!match) return null;
  const [, h = "0", m, s, ms = "0"] = match;
  return (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000 + Number(ms.padEnd(3, "0"));
};

/** Parses SRT or WebVTT text into caption units. */
export const parseSubtitleFile = (content: string) => {
  const cues: TimedCue[] = [];
  const blocks = content.replace(/\r/g, "").replace(/^\uFEFF/, "").split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split("\n");
    const timeIndex = lines.findIndex(line => line.includes("-->"));
    if (timeIndex < 0) continue;
    const [from, to] = lines[timeIndex].split("-->");
    const startMs = parseClock(from ?? "");
    const endMs = parseClock((to ?? "").trim().split(/\s+/)[0] ?? "");
    if (startMs === null || endMs === null) continue;
    const text = lines
      .slice(timeIndex + 1)
      .join(" ")
      .replace(/<[^>]+>/g, "")
      .trim();
    if (text) cues.push({ startMs, endMs, text });
  }
  return cuesToUnits(cues);
};
