import { useCallback, useEffect, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from "react";
import { PLAYBACK_SPEEDS, formatClock, usePlayback } from "./playback.js";
import type {
  PlaybackControls,
  PlaybackSample,
  TimelineEvent,
} from "./playback.js";
import type { Replay } from "./replay.js";

export interface StageRenderContext<
  TWorldHeader = Record<string, unknown>,
  TWorldFrame = Record<string, unknown>,
  TWorldResult = Record<string, unknown>
> {
  replay: Replay<TWorldHeader, TWorldFrame, TWorldResult>;
  sample: PlaybackSample<TWorldFrame> | null;
  controls: PlaybackControls<TWorldFrame>;
}

export interface MatchViewerProps<
  TWorldHeader = Record<string, unknown>,
  TWorldFrame = Record<string, unknown>,
  TWorldResult = Record<string, unknown>
> {
  replay: Replay<TWorldHeader, TWorldFrame, TWorldResult>;
  renderStage: (
    ctx: StageRenderContext<TWorldHeader, TWorldFrame, TWorldResult>
  ) => ReactNode;
  renderHeader?: (
    ctx: StageRenderContext<TWorldHeader, TWorldFrame, TWorldResult>
  ) => ReactNode;
  renderSidebar?: (
    ctx: StageRenderContext<TWorldHeader, TWorldFrame, TWorldResult>
  ) => ReactNode;
  events?: readonly TimelineEvent[];
  speeds?: readonly number[];
  initialSpeed?: number;
  autoPlay?: boolean;
  loop?: boolean;
  /**
   * Set true while more frames may still be appended to this replay.
   * Defaults to false so finished files without a result trailer still
   * support looping and restarting from Play at the end.
   */
  streaming?: boolean;
  enableKeyboardShortcuts?: boolean;
  /**
   * Opt in to page-wide shortcuts when nothing on the page is focused
   * (intended for dedicated full-screen viewer pages). Off by default so
   * embedded viewers never hijack page scrolling or sibling viewers.
   */
  globalKeyboardShortcuts?: boolean;
  className?: string;
  title?: string;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
}

function isInteractiveTarget(
  target: EventTarget | null,
  root: HTMLElement
): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const interactive = target.closest(
    'button, a, input, textarea, select, [contenteditable="true"], [tabindex]'
  );
  return interactive !== null && interactive !== root;
}

function shortHash(hash: string): string {
  return hash.length > 12 ? hash.slice(0, 12) : hash;
}

export function MatchViewer<
  TWorldHeader = Record<string, unknown>,
  TWorldFrame = Record<string, unknown>,
  TWorldResult = Record<string, unknown>
>({
  replay,
  renderStage,
  renderHeader,
  renderSidebar,
  events = [],
  speeds = PLAYBACK_SPEEDS,
  initialSpeed = 1,
  autoPlay = false,
  loop = false,
  streaming = false,
  enableKeyboardShortcuts = true,
  globalKeyboardShortcuts = false,
  className,
  title,
}: MatchViewerProps<TWorldHeader, TWorldFrame, TWorldResult>) {
  const controls = usePlayback(replay.frames, {
    initialSpeed,
    autoPlay,
    loop,
    replayKey: replay.header,
    streaming,
  });
  const [showInfo, setShowInfo] = useState(false);
  const sectionRef = useRef<HTMLElement | null>(null);
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const speedsRef = useRef(speeds);
  speedsRef.current = speeds;

  const ctx: StageRenderContext<TWorldHeader, TWorldFrame, TWorldResult> = {
    replay,
    sample: controls.sample,
    controls,
  };

  const applyShortcut = useCallback(
    (
      event: Pick<
        KeyboardEvent,
        | "key"
        | "metaKey"
        | "ctrlKey"
        | "altKey"
        | "shiftKey"
        | "defaultPrevented"
        | "target"
        | "preventDefault"
      >
    ) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      if (isEditableTarget(event.target)) {
        return;
      }
      const isButton =
        event.target instanceof HTMLElement &&
        event.target.tagName === "BUTTON";
      const activeControls = controlsRef.current;
      const activeSpeeds = speedsRef.current;

      if (event.key === " " && !isButton) {
        event.preventDefault();
        activeControls.togglePlay();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (event.shiftKey) {
          activeControls.pause();
          activeControls.seek(activeControls.time - 5);
        } else {
          activeControls.stepFrame(-1);
        }
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        if (event.shiftKey) {
          activeControls.pause();
          activeControls.seek(activeControls.time + 5);
        } else {
          activeControls.stepFrame(1);
        }
      } else if (event.key === "Home") {
        event.preventDefault();
        activeControls.restart();
      } else if (event.key === "End") {
        event.preventDefault();
        activeControls.jumpToEnd();
      } else if (event.key === "[") {
        const idx = activeSpeeds.indexOf(activeControls.speed);
        if (idx > 0) {
          event.preventDefault();
          activeControls.setSpeed(activeSpeeds[idx - 1]!);
        }
      } else if (event.key === "]") {
        const idx = activeSpeeds.indexOf(activeControls.speed);
        if (idx >= 0 && idx < activeSpeeds.length - 1) {
          event.preventDefault();
          activeControls.setSpeed(activeSpeeds[idx + 1]!);
        }
      }
    },
    []
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (!enableKeyboardShortcuts) {
        return;
      }
      if (
        !(event.target instanceof Node) ||
        !event.currentTarget.contains(event.target)
      ) {
        return;
      }
      applyShortcut(event);
    },
    [enableKeyboardShortcuts, applyShortcut]
  );

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!enableKeyboardShortcuts) {
        return;
      }
      if (
        !(event.target instanceof Node) ||
        !event.currentTarget.contains(event.target)
      ) {
        return;
      }
      if (!isInteractiveTarget(event.target, event.currentTarget)) {
        event.currentTarget.focus({ preventScroll: true });
      }
    },
    [enableKeyboardShortcuts]
  );

  useEffect(() => {
    const el = sectionRef.current;
    if (!enableKeyboardShortcuts || !globalKeyboardShortcuts || !el) {
      return;
    }
    const onWindowKeyDown = (event: KeyboardEvent) => {
      const active = document.activeElement;
      if (
        active !== null &&
        active !== document.body &&
        active !== document.documentElement
      ) {
        return;
      }
      if (event.target instanceof Node && el.contains(event.target)) {
        return;
      }
      applyShortcut(event);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [enableKeyboardShortcuts, globalKeyboardShortcuts, applyShortcut]);

  const span = controls.endTime - controls.startTime;
  const canPlay = replay.frames.length > 1 && span > 0;
  const currentTick = controls.sample?.frame.tick ?? 0;

  return (
    <section
      ref={sectionRef}
      className={className ? `alica-viewer ${className}` : "alica-viewer"}
      aria-label={title ?? "Match viewer"}
      tabIndex={enableKeyboardShortcuts ? 0 : undefined}
      onKeyDown={handleKeyDown}
      onMouseDown={handleMouseDown}
    >
      <div className="alica-viewer__header">
        <div className="alica-viewer__header-main">
          {renderHeader ? (
            renderHeader(ctx)
          ) : (
            <div className="alica-viewer__title-group">
              <span className="alica-viewer__title">
                {title ?? replay.header.world.name}
              </span>
              <span className="alica-viewer__badge">
                {replay.header.world.name} · v{replay.header.world.rulesVersion}
              </span>
            </div>
          )}
        </div>
        <button
          type="button"
          className="alica-viewer__btn alica-viewer__btn--subtle"
          aria-expanded={showInfo}
          onClick={() => setShowInfo((prev) => !prev)}
        >
          {showInfo ? "Hide info" : "Match info"}
        </button>
      </div>

      {showInfo && (
        <div
          className="alica-viewer__info"
          role="region"
          aria-label="Match provenance"
        >
          <dl className="alica-viewer__info-grid">
            <div>
              <dt>World</dt>
              <dd>
                {replay.header.world.name} (rules{" "}
                {replay.header.world.rulesVersion})
              </dd>
            </div>
            <div>
              <dt>Seed</dt>
              <dd>{replay.header.match.seed}</dd>
            </div>
            <div>
              <dt>Step / Duration</dt>
              <dd>
                dt={replay.header.match.dt}s · duration=
                {replay.header.match.duration}s · every{" "}
                {replay.header.match.recordEvery}
              </dd>
            </div>
            <div>
              <dt>Recorded</dt>
              <dd>
                {replay.frames.length} frames
                {replay.result
                  ? ` · ${replay.result.ticks} ticks`
                  : " · incomplete"}
              </dd>
            </div>
            <div>
              <dt>Simulator</dt>
              <dd title={replay.header.provenance.alicaSim.build}>
                alica_sim {replay.header.provenance.alicaSim.version} (
                {shortHash(replay.header.provenance.alicaSim.build)})
              </dd>
            </div>
            {Object.entries(replay.header.provenance.teams).map(
              ([teamName, prov]) => (
                <div key={teamName}>
                  <dt>Team {teamName} plans</dt>
                  <dd title={prov.plans}>{shortHash(prov.plans)}</dd>
                </div>
              )
            )}
          </dl>
        </div>
      )}

      <div className="alica-viewer__body">
        <div className="alica-viewer__stage">
          {replay.frames.length === 0 ? (
            <div className="alica-viewer__empty">
              This replay contains no recorded frames.
            </div>
          ) : (
            renderStage(ctx)
          )}
        </div>
        {renderSidebar && (
          <aside className="alica-viewer__sidebar">{renderSidebar(ctx)}</aside>
        )}
      </div>

      <div className="alica-viewer__controls">
        <div className="alica-viewer__transport">
          <button
            type="button"
            className="alica-viewer__btn"
            aria-label="Restart"
            disabled={replay.frames.length === 0}
            onClick={controls.restart}
            title="Restart (Home)"
          >
            ⏮
          </button>
          <button
            type="button"
            className="alica-viewer__btn"
            aria-label="Step back"
            disabled={
              replay.frames.length === 0 ||
              (controls.sample?.frameIndex ?? 0) === 0
            }
            onClick={() => controls.stepFrame(-1)}
            title="Previous frame (←)"
          >
            ◀
          </button>
          <button
            type="button"
            className="alica-viewer__btn alica-viewer__btn--primary"
            aria-label={controls.playing ? "Pause" : "Play"}
            disabled={!canPlay}
            onClick={controls.togglePlay}
            title="Play / Pause (Space)"
          >
            {controls.playing ? "Pause" : "Play"}
          </button>
          <button
            type="button"
            className="alica-viewer__btn"
            aria-label="Step forward"
            disabled={
              replay.frames.length === 0 ||
              (controls.sample?.frameIndex ?? 0) >= replay.frames.length - 1
            }
            onClick={() => controls.stepFrame(1)}
            title="Next frame (→)"
          >
            ▶
          </button>
        </div>

        <div className="alica-viewer__clock" aria-live="off">
          <span>
            {formatClock(controls.time)} / {formatClock(controls.endTime)}
          </span>
          <span className="alica-viewer__tick">tick {currentTick}</span>
        </div>

        <div className="alica-viewer__scrubber">
          <div className="alica-viewer__scrubber-track">
            <input
              type="range"
              className="alica-viewer__range"
              aria-label="Match timeline"
              min={controls.startTime}
              max={Math.max(controls.endTime, controls.startTime)}
              step="any"
              value={controls.time}
              disabled={!canPlay}
              onChange={(e) => controls.seek(Number(e.target.value))}
            />
            {canPlay && events.length > 0 && (
              <div className="alica-viewer__events" aria-label="Match events">
                {events.map((ev, index) => {
                  const pct = Math.max(
                    0,
                    Math.min(100, ((ev.t - controls.startTime) / span) * 100)
                  );
                  return (
                    <button
                      key={`${ev.t}-${ev.label}-${index}`}
                      type="button"
                      className="alica-viewer__event-marker"
                      style={{
                        left: `${pct}%`,
                        backgroundColor: ev.color,
                      }}
                      title={`${formatClock(ev.t)} · ${ev.label}`}
                      aria-label={`Jump to ${ev.label} at ${formatClock(ev.t)}`}
                      onClick={() => controls.seek(ev.t)}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div
          className="alica-viewer__speeds"
          role="group"
          aria-label="Playback speed"
        >
          {speeds.map((s) => (
            <button
              key={s}
              type="button"
              className={
                controls.speed === s
                  ? "alica-viewer__btn alica-viewer__btn--active"
                  : "alica-viewer__btn"
              }
              aria-pressed={controls.speed === s}
              onClick={() => controls.setSpeed(s)}
            >
              {s}x
            </button>
          ))}
          <button
            type="button"
            className={
              controls.loop
                ? "alica-viewer__btn alica-viewer__btn--active"
                : "alica-viewer__btn"
            }
            aria-pressed={controls.loop}
            onClick={() => controls.setLoop(!controls.loop)}
            title="Toggle loop"
          >
            Loop
          </button>
        </div>
      </div>
    </section>
  );
}
