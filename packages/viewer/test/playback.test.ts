import { describe, expect, it } from "vitest";
import {
  advancePlaybackTime,
  formatClock,
  sampleReplayAtTime,
} from "../src/playback.js";
import type { ReplayFrame } from "../src/replay.js";

const FRAMES: ReplayFrame<{ x: number }>[] = [
  { t: 0, tick: 0, x: 0 },
  { t: 0.5, tick: 5, x: 5 },
  { t: 1.0, tick: 10, x: 10 },
  { t: 2.0, tick: 20, x: 20 },
];

describe("sampleReplayAtTime", () => {
  it("returns null for empty frames", () => {
    expect(sampleReplayAtTime([], 0.5)).toBeNull();
  });

  it("clamps below start and above end", () => {
    const before = sampleReplayAtTime(FRAMES, -1)!;
    expect(before.frameIndex).toBe(0);
    expect(before.nextFrameIndex).toBe(0);
    expect(before.alpha).toBe(0);

    const after = sampleReplayAtTime(FRAMES, 5)!;
    expect(after.frameIndex).toBe(3);
    expect(after.nextFrameIndex).toBe(3);
    expect(after.alpha).toBe(0);
  });

  it("interpolates accurately between frames", () => {
    const mid = sampleReplayAtTime(FRAMES, 1.25)!;
    expect(mid.frameIndex).toBe(2);
    expect(mid.nextFrameIndex).toBe(3);
    expect(mid.alpha).toBeCloseTo(0.25, 10);
    expect(mid.frame.x).toBe(10);
    expect(mid.nextFrame.x).toBe(20);
  });

  it("handles exact frame timestamps and duplicate timestamps without NaN", () => {
    const exact = sampleReplayAtTime(FRAMES, 1.0)!;
    expect(exact.frameIndex).toBe(2);
    expect(exact.alpha).toBe(0);

    const dupTimes: ReplayFrame<{ x: number }>[] = [
      { t: 0, tick: 0, x: 0 },
      { t: 0.5, tick: 1, x: 1 },
      { t: 0.5, tick: 2, x: 2 },
      { t: 1.0, tick: 3, x: 3 },
    ];
    const atDup = sampleReplayAtTime(dupTimes, 0.5)!;
    expect(atDup.frameIndex).toBe(2);
    expect(atDup.alpha).toBe(0);
    expect(Number.isFinite(atDup.alpha)).toBe(true);
  });
});

describe("advancePlaybackTime", () => {
  it("advances by speed and clamps large frame deltas", () => {
    const step = advancePlaybackTime(0.5, 0.05, 2, 0, 10, false);
    expect(step.time).toBeCloseTo(0.6, 10);
    expect(step.playing).toBe(true);

    // Tab background sleep of 30s is clamped to 0.1s * speed.
    const clamped = advancePlaybackTime(0.5, 30, 1, 0, 10, false);
    expect(clamped.time).toBeCloseTo(0.6, 10);
    expect(clamped.playing).toBe(true);
  });

  it("stops at endTime when loop is false and wraps when loop is true", () => {
    const stop = advancePlaybackTime(9.95, 0.1, 1, 0, 10, false);
    expect(stop).toEqual({ time: 10, playing: false });

    const wrap = advancePlaybackTime(9.95, 0.1, 1, 0, 10, true);
    expect(wrap.time).toBeCloseTo(0.05, 10);
    expect(wrap.playing).toBe(true);
  });
});

describe("formatClock", () => {
  it("formats minutes, seconds and tenths", () => {
    expect(formatClock(0)).toBe("00:00.0");
    expect(formatClock(-5)).toBe("00:00.0");
    expect(formatClock(3.45)).toBe("00:03.4");
    expect(formatClock(65.9)).toBe("01:05.9");
    expect(formatClock(3600)).toBe("60:00.0");
  });
});
