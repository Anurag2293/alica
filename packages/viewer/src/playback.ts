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

export function usePlayback<TWorldFrame = Record<string, unknown>>(
  frames: readonly ReplayFrame<TWorldFrame>[],
  options: UsePlaybackOptions = {}
): PlaybackControls<TWorldFrame> {
  const {
    initialSpeed = 1,
    autoPlay = false,
    loop: initialLoop = false,
  } = options;

  const startTime = frames.length > 0 ? frames[0]!.t : 0;
  const endTime = frames.length > 0 ? frames[frames.length - 1]!.t : 0;

  const [time, setTime] = useState<number>(startTime);
  const [playing, setPlaying] = useState<boolean>(
    Boolean(autoPlay && frames.length > 1 && endTime > startTime)
  );
  const [speed, setSpeedState] = useState<number>(
    Number.isFinite(initialSpeed) && initialSpeed > 0 ? initialSpeed : 1
  );
  const [loop, setLoop] = useState<boolean>(Boolean(initialLoop));

  const timeRef = useRef(time);
  timeRef.current = time;

  const speedRef = useRef(speed);
  speedRef.current = speed;

  const loopRef = useRef(loop);
  loopRef.current = loop;

  // Reset cursor when a different replay's frames array is loaded.
  const prevFramesRef = useRef(frames);
  const framesChanged = prevFramesRef.current !== frames;
  const effectiveTime = framesChanged
    ? startTime
    : Math.max(startTime, Math.min(endTime, time));
  timeRef.current = effectiveTime;

  useEffect(() => {
    if (prevFramesRef.current !== frames) {
      prevFramesRef.current = frames;
      timeRef.current = startTime;
      setTime(startTime);
      setPlaying(Boolean(autoPlay && frames.length > 1 && endTime > startTime));
    }
  }, [frames, startTime, endTime, autoPlay]);

  useEffect(() => {
    if (!playing || frames.length <= 1 || endTime <= startTime) {
      return;
    }

    let rafId = 0;
    let lastNow: number | null = null;

    const tick = (now: number) => {
      if (lastNow === null) {
        lastNow = now;
        rafId = requestAnimationFrame(tick);
        return;
      }
      const deltaSeconds = (now - lastNow) / 1000;
      lastNow = now;
      const stepped = advancePlaybackTime(
        timeRef.current,
        deltaSeconds,
        speedRef.current,
        startTime,
        endTime,
        loopRef.current
      );
      timeRef.current = stepped.time;
      setTime(stepped.time);
      if (stepped.playing) {
        rafId = requestAnimationFrame(tick);
      } else {
        setPlaying(false);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing, frames.length, startTime, endTime]);

  const seek = useCallback(
    (nextTime: number) => {
      if (!Number.isFinite(nextTime)) {
        return;
      }
      const clamped = Math.max(startTime, Math.min(endTime, nextTime));
      timeRef.current = clamped;
      setTime(clamped);
    },
    [startTime, endTime]
  );

  const seekFrame = useCallback(
    (index: number) => {
      if (frames.length === 0) {
        return;
      }
      const clampedIdx = Math.max(
        0,
        Math.min(frames.length - 1, Math.trunc(index))
      );
      const nextTime = frames[clampedIdx]!.t;
      timeRef.current = nextTime;
      setTime(nextTime);
    },
    [frames]
  );

  const stepFrame = useCallback(
    (delta: number) => {
      if (frames.length === 0) {
        return;
      }
      setPlaying(false);
      const current = sampleReplayAtTime(frames, timeRef.current);
      const baseIndex = current ? current.frameIndex : 0;
      const targetIndex = Math.max(
        0,
        Math.min(frames.length - 1, baseIndex + Math.trunc(delta))
      );
      const nextTime = frames[targetIndex]!.t;
      timeRef.current = nextTime;
      setTime(nextTime);
    },
    [frames]
  );

  const play = useCallback(() => {
    if (frames.length <= 1 || endTime <= startTime) {
      return;
    }
    if (timeRef.current >= endTime) {
      timeRef.current = startTime;
      setTime(startTime);
    }
    setPlaying(true);
  }, [frames.length, startTime, endTime]);

  const pause = useCallback(() => {
    setPlaying(false);
  }, []);

  const togglePlay = useCallback(() => {
    setPlaying((wasPlaying) => {
      if (wasPlaying) {
        return false;
      }
      if (frames.length <= 1 || endTime <= startTime) {
        return false;
      }
      if (timeRef.current >= endTime) {
        timeRef.current = startTime;
        setTime(startTime);
      }
      return true;
    });
  }, [frames.length, startTime, endTime]);

  const restart = useCallback(() => {
    timeRef.current = startTime;
    setTime(startTime);
  }, [startTime]);

  const jumpToEnd = useCallback(() => {
    setPlaying(false);
    timeRef.current = endTime;
    setTime(endTime);
  }, [endTime]);

  const setSpeed = useCallback((nextSpeed: number) => {
    if (Number.isFinite(nextSpeed) && nextSpeed > 0) {
      setSpeedState(nextSpeed);
    }
  }, []);

  const sample = useMemo(
    () => sampleReplayAtTime(frames, effectiveTime),
    [frames, effectiveTime]
  );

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
