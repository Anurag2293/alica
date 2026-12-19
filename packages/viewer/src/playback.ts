import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReplayFrame } from "./replay.js";

export const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 2, 4] as const;

export interface TimelineEvent {
  t: number;
  label: string;
  color?: string;
  kind?: string;
}

export interface PlaybackSample<TWorldFrame = Record<string, unknown>> {
  time: number;
  frameIndex: number;
  nextFrameIndex: number;
  alpha: number;
  frame: ReplayFrame<TWorldFrame>;
  nextFrame: ReplayFrame<TWorldFrame>;
}

export function sampleReplayAtTime<TWorldFrame = Record<string, unknown>>(
  frames: readonly ReplayFrame<TWorldFrame>[],
  time: number
): PlaybackSample<TWorldFrame> | null {
  const count = frames.length;
  if (count === 0) {
    return null;
  }
  const first = frames[0]!;
  if (count === 1 || !Number.isFinite(time) || time <= first.t) {
    return {
      time: first.t,
      frameIndex: 0,
      nextFrameIndex: 0,
      alpha: 0,
      frame: first,
      nextFrame: first,
    };
  }
  const lastIndex = count - 1;
  const last = frames[lastIndex]!;
  if (time >= last.t) {
    return {
      time: last.t,
      frameIndex: lastIndex,
      nextFrameIndex: lastIndex,
      alpha: 0,
      frame: last,
      nextFrame: last,
    };
  }

  // Find the largest index lo in [0, lastIndex - 1] with frames[lo].t <= time.
  let lo = 0;
  let hi = lastIndex;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid]!.t <= time) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const frame = frames[lo]!;
  const nextFrameIndex = Math.min(lo + 1, lastIndex);
  const nextFrame = frames[nextFrameIndex]!;
  const span = nextFrame.t - frame.t;
  const alpha =
    span > 0 ? Math.min(1, Math.max(0, (time - frame.t) / span)) : 0;

  return {
    time,
    frameIndex: lo,
    nextFrameIndex,
    alpha,
    frame,
    nextFrame,
  };
}

export function advancePlaybackTime(
  currentTime: number,
  deltaSeconds: number,
  speed: number,
  startTime: number,
  endTime: number,
  loop: boolean
): { time: number; playing: boolean } {
  const span = endTime - startTime;
  if (!Number.isFinite(span) || span <= 0) {
    return { time: startTime, playing: false };
  }
  const clampedDelta =
    Number.isFinite(deltaSeconds) && deltaSeconds > 0
      ? Math.min(deltaSeconds, 0.1)
      : 0;
  const effectiveSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
  const base = Number.isFinite(currentTime)
    ? Math.max(startTime, Math.min(endTime, currentTime))
    : startTime;
  const next = base + clampedDelta * effectiveSpeed;

  if (next >= endTime) {
    if (loop) {
      const wrapped = startTime + ((next - startTime) % span);
      return { time: wrapped, playing: true };
    }
    return { time: endTime, playing: false };
  }
  return { time: next, playing: true };
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "00:00.0";
  }
  const tenths = Math.floor(seconds * 10 + 1e-9);
  const mins = Math.floor(tenths / 600);
  const secs = Math.floor((tenths % 600) / 10);
  const dec = tenths % 10;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return `${mm}:${ss}.${dec}`;
}

export interface UsePlaybackOptions {
  initialSpeed?: number;
  autoPlay?: boolean;
  loop?: boolean;
  /**
   * Stable identity for the current replay (e.g. `replay.header`). When this
   * changes, playback resets to the start; when frames are appended under the
   * same identity (e.g. streaming snapshots), the cursor and play state stay.
   */
  replayKey?: unknown;
  /**
   * Whether the replay has finished loading/recording (e.g. `replay.result !== null`).
   * While false, reaching the current frontier pauses at the frontier without looping
   * and resumes automatically when later frames arrive.
   */
  isComplete?: boolean;
}

export interface PlaybackControls<TWorldFrame = Record<string, unknown>> {
  time: number;
  startTime: number;
  endTime: number;
  playing: boolean;
  speed: number;
  loop: boolean;
  sample: PlaybackSample<TWorldFrame> | null;
  play: () => void;
  pause: () => void;
  togglePlay: () => void;
  seek: (time: number) => void;
  seekFrame: (index: number) => void;
  stepFrame: (delta: number) => void;
  restart: () => void;
  jumpToEnd: () => void;
  setSpeed: (speed: number) => void;
  setLoop: (loop: boolean) => void;
}

function isReplayReset<TWorldFrame>(
  prevKey: unknown,
  nextKey: unknown,
  hasKey: boolean,
  prevFrames: readonly ReplayFrame<TWorldFrame>[],
  nextFrames: readonly ReplayFrame<TWorldFrame>[]
): boolean {
  if (hasKey) {
    return prevKey !== nextKey;
  }
  if (prevFrames === nextFrames) {
    return false;
  }
  if (prevFrames.length === 0) {
    return false;
  }
  if (nextFrames.length < prevFrames.length) {
    return true;
  }
  return nextFrames[0] !== prevFrames[0];
}

export function usePlayback<TWorldFrame = Record<string, unknown>>(
  frames: readonly ReplayFrame<TWorldFrame>[],
  options: UsePlaybackOptions = {}
): PlaybackControls<TWorldFrame> {
  const {
    initialSpeed = 1,
    autoPlay = false,
    loop: initialLoop = false,
    replayKey,
    isComplete = true,
  } = options;
  const hasReplayKey = options.replayKey !== undefined;

  const startTime = frames.length > 0 ? frames[0]!.t : 0;
  const endTime = frames.length > 0 ? frames[frames.length - 1]!.t : 0;
  const canPlay = frames.length > 1 && endTime > startTime;

  const [time, setTime] = useState<number>(startTime);
  const [pinnedFrameIndex, setPinnedFrameIndex] = useState<number | null>(null);
  const [playing, setPlaying] = useState<boolean>(Boolean(autoPlay && canPlay));
  const [speed, setSpeedState] = useState<number>(
    Number.isFinite(initialSpeed) && initialSpeed > 0 ? initialSpeed : 1
  );
  const [loop, setLoop] = useState<boolean>(Boolean(initialLoop));

  const timeRef = useRef(time);
  const pinnedRef = useRef(pinnedFrameIndex);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const loopRef = useRef(loop);
  loopRef.current = loop;
  const boundsRef = useRef({
    frameCount: frames.length,
    startTime,
    endTime,
    canPlay,
    isComplete,
  });
  boundsRef.current = {
    frameCount: frames.length,
    startTime,
    endTime,
    canPlay,
    isComplete,
  };
  const lastRafNowRef = useRef<number | null>(null);
  const pendingAutoPlayRef = useRef<boolean>(Boolean(autoPlay && !canPlay));
  const waitingAtFrontierRef = useRef<boolean>(false);

  const prevFramesRef = useRef(frames);
  const prevKeyRef = useRef(replayKey);
  const replayChanged = isReplayReset(
    prevKeyRef.current,
    replayKey,
    hasReplayKey,
    prevFramesRef.current,
    frames
  );

  const effectiveTime = replayChanged
    ? startTime
    : Math.max(startTime, Math.min(endTime, time));
  const effectivePinned =
    replayChanged ||
    pinnedFrameIndex === null ||
    pinnedFrameIndex < 0 ||
    pinnedFrameIndex >= frames.length
      ? null
      : pinnedFrameIndex;

  timeRef.current = effectiveTime;
  pinnedRef.current = effectivePinned;

  useEffect(() => {
    const changed = isReplayReset(
      prevKeyRef.current,
      replayKey,
      hasReplayKey,
      prevFramesRef.current,
      frames
    );
    prevFramesRef.current = frames;
    prevKeyRef.current = replayKey;
    if (changed) {
      timeRef.current = startTime;
      pinnedRef.current = null;
      lastRafNowRef.current = null;
      pendingAutoPlayRef.current = Boolean(autoPlay && !canPlay);
      waitingAtFrontierRef.current = false;
      setTime(startTime);
      setPinnedFrameIndex(null);
      setPlaying(Boolean(autoPlay && canPlay));
      return;
    }
    if (pendingAutoPlayRef.current && canPlay) {
      pendingAutoPlayRef.current = false;
      setPlaying(true);
      return;
    }
    if (waitingAtFrontierRef.current && canPlay) {
      if (endTime > timeRef.current) {
        waitingAtFrontierRef.current = false;
        setPlaying(true);
      } else if (isComplete) {
        waitingAtFrontierRef.current = false;
        if (loopRef.current) {
          timeRef.current = startTime;
          pinnedRef.current = null;
          setPinnedFrameIndex(null);
          setTime(startTime);
          setPlaying(true);
        }
      }
    }
  }, [
    frames,
    replayKey,
    hasReplayKey,
    startTime,
    endTime,
    canPlay,
    isComplete,
    autoPlay,
  ]);

  useEffect(() => {
    if (!playing || !canPlay) {
      lastRafNowRef.current = null;
      return;
    }

    let rafId = 0;

    const tick = (now: number) => {
      const prevNow = lastRafNowRef.current;
      lastRafNowRef.current = now;
      if (prevNow === null) {
        rafId = requestAnimationFrame(tick);
        return;
      }
      const deltaSeconds = (now - prevNow) / 1000;
      const {
        startTime: curStart,
        endTime: curEnd,
        isComplete: curComplete,
      } = boundsRef.current;
      const prevTime = timeRef.current;
      const effectiveLoop = curComplete ? loopRef.current : false;
      const stepped = advancePlaybackTime(
        prevTime,
        deltaSeconds,
        speedRef.current,
        curStart,
        curEnd,
        effectiveLoop
      );
      if (stepped.time !== prevTime) {
        timeRef.current = stepped.time;
        pinnedRef.current = null;
        setPinnedFrameIndex(null);
        setTime(stepped.time);
      } else if (!stepped.playing && pinnedRef.current !== null) {
        // Advancing across trailing frames sharing endTime reaches the final frame.
        pinnedRef.current = null;
        setPinnedFrameIndex(null);
      }
      if (stepped.playing) {
        rafId = requestAnimationFrame(tick);
      } else {
        lastRafNowRef.current = null;
        waitingAtFrontierRef.current = !curComplete;
        setPlaying(false);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing, canPlay]);

  const seek = useCallback(
    (nextTime: number) => {
      if (!Number.isFinite(nextTime)) {
        return;
      }
      pendingAutoPlayRef.current = false;
      waitingAtFrontierRef.current = false;
      const clamped = Math.max(startTime, Math.min(endTime, nextTime));
      timeRef.current = clamped;
      pinnedRef.current = null;
      setPinnedFrameIndex(null);
      setTime(clamped);
    },
    [startTime, endTime]
  );

  const seekFrame = useCallback(
    (index: number) => {
      if (frames.length === 0) {
        return;
      }
      pendingAutoPlayRef.current = false;
      waitingAtFrontierRef.current = false;
      const clampedIdx = Math.max(
        0,
        Math.min(frames.length - 1, Math.trunc(index))
      );
      const nextTime = frames[clampedIdx]!.t;
      timeRef.current = nextTime;
      pinnedRef.current = clampedIdx;
      setPinnedFrameIndex(clampedIdx);
      setTime(nextTime);
    },
    [frames]
  );

  const stepFrame = useCallback(
    (delta: number) => {
      if (frames.length === 0) {
        return;
      }
      pendingAutoPlayRef.current = false;
      waitingAtFrontierRef.current = false;
      setPlaying(false);
      const currentSample = sampleReplayAtTime(frames, timeRef.current);
      const baseIndex =
        pinnedRef.current !== null &&
        pinnedRef.current >= 0 &&
        pinnedRef.current < frames.length
          ? pinnedRef.current
          : currentSample
          ? currentSample.frameIndex
          : 0;
      const targetIndex = Math.max(
        0,
        Math.min(frames.length - 1, baseIndex + Math.trunc(delta))
      );
      const nextTime = frames[targetIndex]!.t;
      timeRef.current = nextTime;
      pinnedRef.current = targetIndex;
      setPinnedFrameIndex(targetIndex);
      setTime(nextTime);
    },
    [frames]
  );

  const startPlayback = useCallback(() => {
    const {
      canPlay: playable,
      frameCount,
      startTime: curStart,
      endTime: curEnd,
      isComplete: curComplete,
    } = boundsRef.current;
    if (!playable) {
      return false;
    }
    pendingAutoPlayRef.current = false;
    const isAtFinalFrame =
      pinnedRef.current !== null
        ? pinnedRef.current >= frameCount - 1
        : timeRef.current >= curEnd;
    if (isAtFinalFrame) {
      if (!curComplete && waitingAtFrontierRef.current) {
        // Already caught up to a live streaming frontier: wait for more frames
        // rather than jumping back to tick 0.
        return false;
      }
      waitingAtFrontierRef.current = false;
      timeRef.current = curStart;
      pinnedRef.current = null;
      setPinnedFrameIndex(null);
      setTime(curStart);
    } else {
      waitingAtFrontierRef.current = false;
    }
    return true;
  }, []);

  const play = useCallback(() => {
    if (startPlayback()) {
      setPlaying(true);
    }
  }, [startPlayback]);

  const pause = useCallback(() => {
    pendingAutoPlayRef.current = false;
    waitingAtFrontierRef.current = false;
    setPlaying(false);
  }, []);

  const togglePlay = useCallback(() => {
    setPlaying((wasPlaying) => {
      if (wasPlaying) {
        pendingAutoPlayRef.current = false;
        waitingAtFrontierRef.current = false;
        return false;
      }
      return startPlayback();
    });
  }, [startPlayback]);

  const restart = useCallback(() => {
    pendingAutoPlayRef.current = false;
    waitingAtFrontierRef.current = false;
    timeRef.current = startTime;
    const idx = frames.length > 0 ? 0 : null;
    pinnedRef.current = idx;
    setPinnedFrameIndex(idx);
    setTime(startTime);
  }, [frames.length, startTime]);

  const jumpToEnd = useCallback(() => {
    pendingAutoPlayRef.current = false;
    waitingAtFrontierRef.current = false;
    setPlaying(false);
    timeRef.current = endTime;
    const idx = frames.length > 0 ? frames.length - 1 : null;
    pinnedRef.current = idx;
    setPinnedFrameIndex(idx);
    setTime(endTime);
  }, [frames.length, endTime]);

  const setSpeed = useCallback((nextSpeed: number) => {
    if (Number.isFinite(nextSpeed) && nextSpeed > 0) {
      setSpeedState(nextSpeed);
    }
  }, []);

  const sample = useMemo(() => {
    if (effectivePinned !== null && frames[effectivePinned] !== undefined) {
      const frame = frames[effectivePinned]!;
      return {
        time: frame.t,
        frameIndex: effectivePinned,
        nextFrameIndex: effectivePinned,
        alpha: 0,
        frame,
        nextFrame: frame,
      };
    }
    return sampleReplayAtTime(frames, effectiveTime);
  }, [frames, effectiveTime, effectivePinned]);

  return {
    time: effectiveTime,
    startTime,
    endTime,
    playing,
    speed,
    loop,
    sample,
    play,
    pause,
    togglePlay,
    seek,
    seekFrame,
    stepFrame,
    restart,
    jumpToEnd,
    setSpeed,
    setLoop,
  };
}
