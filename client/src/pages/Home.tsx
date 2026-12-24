import { YouTubeStage } from "@/components/YouTubeStage";
import { useLanguage } from "@/contexts/LanguageContext";
import { apiUrl, wakeServer } from "@/lib/api";
import { fetchCaptionUnits, NoCaptionsError } from "@/lib/captions";
import { loadCachedCues, saveCachedCues } from "@/lib/cueCache";
import { syncCopy } from "@/lib/i18nSync";
import { mergeProgressiveCues } from "@/lib/progressiveCues";
import { parseSubtitleFile } from "@/lib/subtitleFile";
import { buildCues, runTranslation, type EngineStatus } from "@/lib/translateEngine";
import { getYouTubeVideoId } from "@/lib/youtubeUrl";
import {
  TRANSLATION_LANGUAGES,
  type CaptionUnit,
  type SubtitleCue,
  type TargetLanguageCode,
} from "../../../shared/translation";
import { ArrowRight, ClipboardPaste, FileText, Languages, Loader2, Minus, Plus, RotateCcw, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import "@/glass.css";

type Phase = "idle" | "fetching" | "translating" | "done" | "official" | "cached" | "legacy" | "queue" | "daily" | "failed";
type Origin = "auto" | "manual" | "server" | "file" | null;

const OFFSET_KEY = "understand:syncOffsetMs";
const INTRO_KEY = "understand:intro:v1";

const readOffset = () => {
  const value = Number(localStorage.getItem(OFFSET_KEY));
  return Number.isFinite(value) ? value : 0;
};

export default function Home() {
  const { direction, interfaceLanguage, t, toggleLanguage } = useLanguage();
  const sc = syncCopy[interfaceLanguage];
  const [url, setUrl] = useState("");
  const [language, setLanguage] = useState<TargetLanguageCode>("ar");
  const [videoId, setVideoId] = useState<string | null>(null);
  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [isFocusMode, setIsFocusMode] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [origin, setOrigin] = useState<Origin>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [syncOffsetMs, setSyncOffsetMs] = useState(readOffset);
  const [showIntro, setShowIntro] = useState(() => localStorage.getItem(INTRO_KEY) !== "1");
  const abortRef = useRef<AbortController | null>(null);
  const streamRef = useRef<EventSource | null>(null);
  const playheadMsRef = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);

  const selectedLanguage = TRANSLATION_LANGUAGES.find(item => item.code === language) ?? TRANSLATION_LANGUAGES[0];

  useEffect(() => {
    wakeServer();
    return () => {
      abortRef.current?.abort();
      streamRef.current?.close();
    };
  }, []);

  const changeOffset = (value: number) => {
    setSyncOffsetMs(value);
    localStorage.setItem(OFFSET_KEY, String(value));
  };

  const stopAll = () => {
    abortRef.current?.abort();
    streamRef.current?.close();
    abortRef.current = new AbortController();
    return abortRef.current;
  };

  const translateUnits = async (units: CaptionUnit[], id: string, controller: AbortController, sourceOrigin: Origin) => {
    setOrigin(sourceOrigin);
    setPhase("translating");
    setProgress({ done: 0, total: 1 });
    let latest: SubtitleCue[] = [];
    await runTranslation({
      videoId: id,
      targetLanguage: language,
      units,
      signal: controller.signal,
      getPlayheadMs: () => playheadMsRef.current,
      onCues: (next, done, total) => {
        latest = next;
        setCues(next);
        setProgress({ done, total });
      },
      onStatus: (status: EngineStatus) => {
        if (controller.signal.aborted) return;
        if (status === "complete") {
          setPhase("done");
          saveCachedCues(id, language, latest, true);
        } else if (status === "daily") setPhase("daily");
        else if (status === "failed") setPhase("failed");
        else setPhase("translating");
      },
    });
  };

  const startLegacyStream = (controller: AbortController, id: string) => {
    setPhase("legacy");
    const endpoint = new URL(apiUrl("/api/video/translate-stream"), window.location.origin);
    endpoint.searchParams.set("youtubeUrl", `https://www.youtube.com/watch?v=${id}`);
    endpoint.searchParams.set("targetLanguage", language);
    const stream = new EventSource(endpoint);
    streamRef.current = stream;
    let terminal = false;
    stream.addEventListener("cue", event => {
      if (controller.signal.aborted) return;
      try {
        const cue = (JSON.parse((event as MessageEvent<string>).data) as { cue?: SubtitleCue }).cue;
        if (cue) setCues(previous => mergeProgressiveCues(previous, [cue]));
      } catch {
        // Ignore a partial event.
      }
    });
    stream.addEventListener("complete", () => {
      terminal = true;
      if (!controller.signal.aborted) setPhase("done");
      stream.close();
    });
    stream.addEventListener("waiting", event => {
      terminal = true;
      try {
        const reason = (JSON.parse((event as MessageEvent<string>).data) as { reason?: string }).reason;
        setPhase(reason === "daily" ? "daily" : "queue");
      } catch {
        setPhase("queue");
      }
      stream.close();
    });
    stream.onerror = () => {
      if (terminal || controller.signal.aborted) return;
      setPhase("failed");
      stream.close();
    };
  };

  const begin = async (rawUrl = url) => {
    const id = getYouTubeVideoId(rawUrl);
    if (!id) {
      setVideoId(null);
      setLocalError(t.invalidLink);
      return;
    }
    const controller = stopAll();
    setLocalError(null);
    setCues([]);
    setVideoId(id);
    setOrigin(null);
    setProgress({ done: 0, total: 0 });

    const cached = loadCachedCues(id, language);
    if (cached?.complete && cached.cues.length > 0) {
      setCues(cached.cues);
      setPhase("cached");
      return;
    }

    setPhase("fetching");
    try {
      const result = await fetchCaptionUnits(id, language, controller.signal);
      if (controller.signal.aborted) return;
      if (result.alreadyInTarget) {
        setCues(buildCues(result.units, new Map(result.units.map(unit => [unit.id, unit.text]))));
        setOrigin("manual");
        setPhase("official");
        return;
      }
      await translateUnits(result.units, id, controller, result.origin);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof NoCaptionsError) startLegacyStream(controller, id);
      else setPhase("failed");
    }
  };

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void begin();
  };

  const pasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) setUrl(text.trim());
    } catch {
      // Clipboard permission denied: the user can paste manually.
    }
  };

  const onFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const id = getYouTubeVideoId(url);
    if (!id) return setLocalError(sc.needVideoFirst);
    const units = parseSubtitleFile(await file.text());
    if (units.length === 0) return setLocalError(sc.fileError);
    const controller = stopAll();
    setLocalError(null);
    setCues([]);
    setVideoId(id);
    await translateUnits(units, id, controller, "file");
  };

  const busy = phase === "fetching" || phase === "translating" || phase === "legacy";
  const percent = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  const statusText: Record<Phase, string | null> = {
    idle: null,
    fetching: sc.stepFetching,
    translating: `${sc.stepTranslating} ${percent}%`,
    done: sc.stepDone,
    official: sc.stepOfficial,
    cached: sc.stepCached,
    legacy: `${sc.stepFallbackAudio} ${t.streamingTranslation}`,
    queue: t.capacityPaused,
    daily: t.dailyCapacity,
    failed: progress.total > 0 ? sc.stepFailedSome : t.translationFailed,
  };
  const originText: Record<Exclude<Origin, null>, string> = { auto: sc.sourceAuto, manual: sc.sourceManual, server: sc.sourceServer, file: sc.sourceFile };

  return (
    <div dir={direction} className="g-app min-h-screen w-full max-w-full overflow-x-clip">
      <div className="g-wallpaper" aria-hidden="true" />

      {showIntro && (
        <div className="g-intro" role="dialog" aria-modal="true">
          <div className="g-glass g-rings g-intro-card">
            <div className="g-logo g-logo-lg" aria-hidden="true"><Sparkles className="size-9" /></div>
            <h2 className="g-title-sm">{sc.introTitle}</h2>
            <p className="g-muted">{sc.introBody}</p>
            <button type="button" className="g-btn" onClick={() => { localStorage.setItem(INTRO_KEY, "1"); setShowIntro(false); }}>{sc.start}</button>
          </div>
        </div>
      )}

      <div className="g-container">
        {!isFocusMode && (
          <header className="g-glass g-header">
            <div className="g-brand">
              <span className="g-logo" aria-hidden="true"><Sparkles className="size-5" /></span>
              <div>
                <p className="g-eyebrow">{t.liveSubtitleTranslation}</p>
                <h1 className="g-brand-name">Understand</h1>
              </div>
            </div>
            <button type="button" onClick={toggleLanguage} aria-label={t.switchLanguage} title={t.switchLanguage} className="g-icon-btn">
              <Languages className="size-4" aria-hidden="true" />
              <span className="sr-only">{interfaceLanguage === "ar" ? "EN" : "ع"}</span>
            </button>
          </header>
        )}

        {!isFocusMode && (
          <section className="g-glass g-rings g-card">
            <h2 className="g-title">{sc.pasteTitle}</h2>
            <p className="g-muted">{sc.pasteBody}</p>
            <form onSubmit={submit} className="g-form">
              <label className="sr-only" htmlFor="youtube-url">{t.youtubeUrlLabel}</label>
              <div className="g-input-wrap">
                <input id="youtube-url" value={url} onChange={event => setUrl(event.target.value)} placeholder={t.youtubeUrlPlaceholder} inputMode="url" required className="g-input" dir="ltr" />
                <button type="button" onClick={() => void pasteFromClipboard()} className="g-icon-btn g-input-btn" aria-label={sc.fromClipboard} title={sc.fromClipboard}>
                  <ClipboardPaste className="size-4" aria-hidden="true" />
                </button>
              </div>
              <label className="g-field-label" htmlFor="target-language">{sc.language}</label>
              <select id="target-language" value={language} onChange={event => setLanguage(event.target.value as TargetLanguageCode)} className="g-input g-select">
                {TRANSLATION_LANGUAGES.map(item => <option key={item.code} value={item.code}>{item.label}</option>)}
              </select>
              <div className="g-actions">
                <button type="submit" disabled={!url.trim() || busy} className="g-btn">
                  {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ArrowRight className="size-4 g-flip" aria-hidden="true" />}
                  {busy ? t.prepare : t.translate}
                </button>
                <button type="button" className="g-link" onClick={() => fileRef.current?.click()}>
                  <FileText className="size-4" aria-hidden="true" /> {sc.uploadSubtitles}
                </button>
                <input ref={fileRef} type="file" accept=".srt,.vtt,text/vtt,application/x-subrip,text/plain" className="hidden" onChange={event => void onFile(event)} />
              </div>
            </form>
            {localError && <p role="alert" className="g-error">{localError}</p>}
          </section>
        )}

        {!isFocusMode && statusText[phase] && (
          <section className="g-glass g-card g-status" role="status">
            <div className="g-status-row">
              <p className="g-status-text">{statusText[phase]}</p>
              {(phase === "failed" || phase === "daily") && videoId && (
                <button type="button" className="g-icon-btn" onClick={() => void begin()} aria-label={sc.retry} title={sc.retry}><RotateCcw className="size-4" /></button>
              )}
            </div>
            {phase === "translating" && <div className="g-progress" aria-hidden="true"><span style={{ width: `${percent}%` }} /></div>}
            <div className="g-chips">
              {origin && <span className="g-chip">{originText[origin]}</span>}
              {cues.length > 0 && <span className="g-chip">{cues.length} {sc.lines}</span>}
            </div>
          </section>
        )}

        <section className={isFocusMode ? "g-focus" : "g-glass g-card g-player-card"}>
          {!isFocusMode && <p className="g-eyebrow g-eyebrow-dark">{sc.playerTitle}</p>}
          <YouTubeStage
            videoId={videoId}
            cues={cues}
            subtitleDirection={selectedLanguage.dir}
            isFocusMode={isFocusMode}
            isPreparingNext={busy}
            onDurationChange={() => undefined}
            onToggleFocusMode={() => setIsFocusMode(value => !value)}
            syncOffsetMs={syncOffsetMs}
            onSyncOffsetChange={changeOffset}
            onPlayhead={seconds => { playheadMsRef.current = seconds * 1000; }}
          />
        </section>

        {!isFocusMode && videoId && (
          <section className="g-glass g-card">
            <div className="g-sync-head">
              <div>
                <p className="g-card-title">{sc.syncTitle}</p>
                <p className="g-muted g-small">{sc.syncHint}</p>
              </div>
              <span className="g-chip" dir="ltr">{syncOffsetMs > 0 ? "+" : ""}{syncOffsetMs} {sc.syncMs}</span>
            </div>
            <div className="g-sync-row">
              <button type="button" className="g-icon-btn" onClick={() => changeOffset(Math.max(-3000, syncOffsetMs - 100))} aria-label={sc.syncEarlier}><Minus className="size-4" /></button>
              <input type="range" min={-2000} max={2000} step={50} value={syncOffsetMs} onChange={event => changeOffset(Number(event.target.value))} className="g-range" dir="ltr" aria-label={sc.syncTitle} />
              <button type="button" className="g-icon-btn" onClick={() => changeOffset(Math.min(3000, syncOffsetMs + 100))} aria-label={sc.syncLater}><Plus className="size-4" /></button>
              <button type="button" className="g-link" onClick={() => changeOffset(0)}>{sc.syncReset}</button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
