import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MatchViewer } from "../src/MatchViewer.js";
import { ReplayBuilder, parseReplay } from "../src/replay.js";

afterEach(() => {
  cleanup();
});

const SAMPLE_REPLAY = parseReplay(
  [
    JSON.stringify({
      format: "alica-sim-replay",
      version: 1,
      match: {
        world: { plugin: "demo_world" },
        seed: 7,
        dt: 0.1,
        duration: 1.0,
        recordEvery: 1,
        teams: [
          { name: "Blue", players: [{ name: "b1", id: 1 }] },
          { name: "Red", players: [{ name: "r1", id: 2 }] },
        ],
      },
      provenance: {
        alicaSim: { version: "0.1.0", build: "1234567890abcdef" },
        teams: {
          Blue: { plans: "aaaaaaaaaaaaaaaa", libraries: {} },
          Red: { plans: "bbbbbbbbbbbbbbbb", libraries: {} },
        },
      },
      world: { name: "demo", rulesVersion: "0.1.0" },
    }),
    JSON.stringify({ t: 0, tick: 0, label: "kickoff" }),
    JSON.stringify({ t: 0.1, tick: 1, label: "mid" }),
    JSON.stringify({ t: 0.2, tick: 2, label: "goal" }),
    JSON.stringify({ result: { winner: "Blue" }, ticks: 2 }),
  ].join("\n")
);

describe("MatchViewer", () => {
  it("renders current frame, steps frames, jumps to event markers, and toggles provenance info", () => {
    render(
      <MatchViewer
        replay={SAMPLE_REPLAY}
        title="Blue vs Red"
        events={[{ t: 0.2, label: "Goal Blue", color: "#2563eb" }]}
        renderStage={({ sample }) => (
          <div data-testid="stage">{String(sample?.frame.label)}</div>
        )}
      />
    );

    expect(screen.getByTestId("stage").textContent).toBe("kickoff");
    expect(screen.getByText("tick 0")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Step forward" }));
    expect(screen.getByTestId("stage").textContent).toBe("mid");
    expect(screen.getByText("tick 1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Jump to Goal Blue/i }));
    expect(screen.getByTestId("stage").textContent).toBe("goal");
    expect(screen.getByText("tick 2")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(screen.getByTestId("stage").textContent).toBe("kickoff");

    fireEvent.click(screen.getByRole("button", { name: "Match info" }));
    expect(screen.getByText("1234567890ab", { exact: false })).toBeTruthy();
    expect(screen.getByText("aaaaaaaaaaaa")).toBeTruthy();
  });

  it("supports keyboard stepping and speed selection scoped to the focused viewer", () => {
    render(
      <div>
        <button type="button">Outside</button>
        <MatchViewer
          replay={SAMPLE_REPLAY}
          title="Viewer A"
          renderStage={({ sample, controls }) => (
            <div>
              <span data-testid="tick-a">{sample?.frame.tick}</span>
              <span data-testid="speed-a">{controls.speed}</span>
            </div>
          )}
        />
        <MatchViewer
          replay={SAMPLE_REPLAY}
          title="Viewer B"
          renderStage={({ sample, controls }) => (
            <div>
              <span data-testid="tick-b">{sample?.frame.tick}</span>
              <span data-testid="speed-b">{controls.speed}</span>
            </div>
          )}
        />
      </div>
    );

    const viewerB = screen.getByRole("region", { name: "Viewer B" });
    viewerB.focus();

    fireEvent.keyDown(viewerB, { key: "ArrowRight" });
    expect(screen.getByTestId("tick-a").textContent).toBe("0");
    expect(screen.getByTestId("tick-b").textContent).toBe("1");

    fireEvent.keyDown(viewerB, { key: "End" });
    expect(screen.getByTestId("tick-b").textContent).toBe("2");

    fireEvent.keyDown(viewerB, { key: "Home" });
    expect(screen.getByTestId("tick-b").textContent).toBe("0");

    fireEvent.keyDown(viewerB, { key: "]" });
    expect(screen.getByTestId("speed-a").textContent).toBe("1");
    expect(screen.getByTestId("speed-b").textContent).toBe("2");

    fireEvent.keyDown(viewerB, { key: "[" });
    expect(screen.getByTestId("speed-b").textContent).toBe("1");

    // Key events outside the viewer must not be intercepted or change either viewer.
    const outside = screen.getByRole("button", { name: "Outside" });
    outside.focus();
    const ev = new KeyboardEvent("keydown", {
      key: "Home",
      bubbles: true,
      cancelable: true,
    });
    outside.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(screen.getByTestId("tick-a").textContent).toBe("0");
    expect(screen.getByTestId("tick-b").textContent).toBe("0");
  });

  it("steps through every frame even when consecutive frames share a timestamp", () => {
    const dupReplay = parseReplay(
      [
        JSON.stringify({
          format: "alica-sim-replay",
          version: 1,
          match: {
            world: { plugin: "demo_world" },
            seed: 1,
            dt: 0.1,
            duration: 1.0,
            recordEvery: 1,
            teams: [{ name: "Blue", players: [{ name: "b1", id: 1 }] }],
          },
          provenance: {
            alicaSim: { version: "0.1.0", build: "abc" },
            teams: { Blue: { plans: "aaaa", libraries: {} } },
          },
          world: { name: "demo", rulesVersion: "0.1.0" },
        }),
        JSON.stringify({ t: 0, tick: 0 }),
        JSON.stringify({ t: 0.5, tick: 1 }),
        JSON.stringify({ t: 0.5, tick: 2 }),
        JSON.stringify({ t: 1.0, tick: 3 }),
      ].join("\n")
    );

    render(
      <MatchViewer
        replay={dupReplay}
        title="Dup"
        renderStage={({ sample }) => (
          <span data-testid="tick">{sample?.frame.tick}</span>
        )}
      />
    );

    const viewer = screen.getByRole("region", { name: "Dup" });
    fireEvent.keyDown(viewer, { key: "End" });
    expect(screen.getByTestId("tick").textContent).toBe("3");

    fireEvent.click(screen.getByRole("button", { name: "Step back" }));
    expect(screen.getByTestId("tick").textContent).toBe("2");

    fireEvent.click(screen.getByRole("button", { name: "Step back" }));
    expect(screen.getByTestId("tick").textContent).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Step back" }));
    expect(screen.getByTestId("tick").textContent).toBe("0");
  });

  it("preserves cursor and snapshots when streaming frames via ReplayBuilder.snapshot()", () => {
    const builder = new ReplayBuilder();
    builder.pushLine(
      JSON.stringify({
        format: "alica-sim-replay",
        version: 1,
        match: {
          world: { plugin: "demo_world" },
          seed: 5,
          dt: 0.1,
          duration: 1.0,
          recordEvery: 1,
          teams: [{ name: "Blue", players: [{ name: "b1", id: 1 }] }],
        },
        provenance: {
          alicaSim: { version: "0.1.0", build: "abc" },
          teams: { Blue: { plans: "aaaa", libraries: {} } },
        },
        world: { name: "demo", rulesVersion: "0.1.0" },
      })
    );
    builder.pushLine(JSON.stringify({ t: 0, tick: 0 }));
    builder.pushLine(JSON.stringify({ t: 0.1, tick: 1 }));
    const snap1 = builder.snapshot()!;

    const { rerender } = render(
      <MatchViewer
        replay={snap1}
        renderStage={({ sample }) => (
          <span data-testid="tick">{sample?.frame.tick}</span>
        )}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Step forward" }));
    expect(screen.getByTestId("tick").textContent).toBe("1");

    builder.pushLine(JSON.stringify({ t: 0.2, tick: 2 }));
    const snap2 = builder.snapshot()!;
    // Earlier snapshot stays independent.
    expect(snap1.frames).toHaveLength(2);
    expect(snap2.frames).toHaveLength(3);

    rerender(
      <MatchViewer
        replay={snap2}
        renderStage={({ sample }) => (
          <span data-testid="tick">{sample?.frame.tick}</span>
        )}
      />
    );
    // Cursor stays at tick 1 instead of snapping back to tick 0.
    expect(screen.getByTestId("tick").textContent).toBe("1");
  });

  it("resets playback cursor to start when switching replays", () => {
    const secondReplay = parseReplay(
      [
        JSON.stringify({
          format: "alica-sim-replay",
          version: 1,
          match: {
            world: { plugin: "demo_world" },
            seed: 9,
            dt: 0.1,
            duration: 0.5,
            recordEvery: 1,
            teams: [{ name: "Blue", players: [{ name: "b1", id: 1 }] }],
          },
          provenance: {
            alicaSim: { version: "0.1.0", build: "abcdef123456" },
            teams: { Blue: { plans: "cccccccccccccccc", libraries: {} } },
          },
          world: { name: "demo", rulesVersion: "0.1.0" },
        }),
        JSON.stringify({ t: 0, tick: 0, label: "second-start" }),
        JSON.stringify({ t: 0.1, tick: 1, label: "second-end" }),
      ].join("\n")
    );

    const { rerender } = render(
      <MatchViewer
        replay={SAMPLE_REPLAY}
        title="Switchable"
        renderStage={({ sample }) => (
          <div data-testid="stage">{String(sample?.frame.label)}</div>
        )}
      />
    );

    const viewer = screen.getByRole("region", { name: "Switchable" });
    fireEvent.keyDown(viewer, { key: "End" });
    expect(screen.getByTestId("stage").textContent).toBe("goal");

    rerender(
      <MatchViewer
        replay={secondReplay}
        title="Switchable"
        renderStage={({ sample }) => (
          <div data-testid="stage">{String(sample?.frame.label)}</div>
        )}
      />
    );
    expect(screen.getByTestId("stage").textContent).toBe("second-start");
  });

  it("starts autoPlay once a streamed replay grows from 0 or 1 frames to playable", () => {
    const builder = new ReplayBuilder();
    builder.pushLine(
      JSON.stringify({
        format: "alica-sim-replay",
        version: 1,
        match: {
          world: { plugin: "demo_world" },
          seed: 5,
          dt: 0.1,
          duration: 1.0,
          recordEvery: 1,
          teams: [{ name: "Blue", players: [{ name: "b1", id: 1 }] }],
        },
        provenance: {
          alicaSim: { version: "0.1.0", build: "abc" },
          teams: { Blue: { plans: "aaaa", libraries: {} } },
        },
        world: { name: "demo", rulesVersion: "0.1.0" },
      })
    );

    const { rerender } = render(
      <MatchViewer
        replay={builder.snapshot()!}
        autoPlay
        renderStage={({ sample }) => (
          <span data-testid="tick">{sample?.frame.tick ?? -1}</span>
        )}
      />
    );
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();

    builder.pushLine(JSON.stringify({ t: 0, tick: 0 }));
    rerender(
      <MatchViewer
        replay={builder.snapshot()!}
        autoPlay
        renderStage={({ sample }) => (
          <span data-testid="tick">{sample?.frame.tick ?? -1}</span>
        )}
      />
    );
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();

    builder.pushLine(JSON.stringify({ t: 0.5, tick: 5 }));
    rerender(
      <MatchViewer
        replay={builder.snapshot()!}
        autoPlay
        renderStage={({ sample }) => (
          <span data-testid="tick">{sample?.frame.tick ?? -1}</span>
        )}
      />
    );
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("advances playback smoothly even when new snapshots arrive every animation frame", () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      });
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        callbacks.delete(id);
      });

    try {
      const builder = new ReplayBuilder();
      builder.pushLine(
        JSON.stringify({
          format: "alica-sim-replay",
          version: 1,
          match: {
            world: { plugin: "demo_world" },
            seed: 5,
            dt: 0.1,
            duration: 2.0,
            recordEvery: 1,
            teams: [{ name: "Blue", players: [{ name: "b1", id: 1 }] }],
          },
          provenance: {
            alicaSim: { version: "0.1.0", build: "abc" },
            teams: { Blue: { plans: "aaaa", libraries: {} } },
          },
          world: { name: "demo", rulesVersion: "0.1.0" },
        })
      );
      builder.pushLine(JSON.stringify({ t: 0, tick: 0 }));
      builder.pushLine(JSON.stringify({ t: 0.1, tick: 1 }));

      const { rerender } = render(
        <MatchViewer
          replay={builder.snapshot()!}
          autoPlay
          renderStage={({ controls }) => (
            <span data-testid="time">{controls.time.toFixed(3)}</span>
          )}
        />
      );

      let now = 1000;
      for (let i = 2; i <= 7; i += 1) {
        act(() => {
          const pending = Array.from(callbacks.entries());
          callbacks.clear();
          for (const [, cb] of pending) {
            cb(now);
          }
        });
        now += 50;
        builder.pushLine(JSON.stringify({ t: i * 0.1, tick: i }));
        rerender(
          <MatchViewer
            replay={builder.snapshot()!}
            autoPlay
            renderStage={({ controls }) => (
              <span data-testid="time">{controls.time.toFixed(3)}</span>
            )}
          />
        );
      }

      expect(Number(screen.getByTestId("time").textContent)).toBeGreaterThan(
        0.2
      );
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it("ignores key events bubbling from a portaled dialog and keeps page-level shortcuts opt-in", () => {
    render(
      <div>
        <MatchViewer
          replay={SAMPLE_REPLAY}
          title="PortalViewer"
          renderStage={({ sample }) => (
            <div data-testid="stage-box">tick {sample?.frame.tick}</div>
          )}
          renderSidebar={() =>
            createPortal(
              <div role="dialog">
                <button type="button">Close portal</button>
              </div>,
              document.body
            )
          }
        />
        <MatchViewer
          replay={SAMPLE_REPLAY}
          title="DisabledViewer"
          enableKeyboardShortcuts={false}
          renderStage={({ sample }) => (
            <div data-testid="disabled-stage">tick {sample?.frame.tick}</div>
          )}
        />
      </div>
    );

    // By default (globalKeyboardShortcuts=false), unfocused page keys are not hijacked.
    const bodyEnd = new KeyboardEvent("keydown", {
      key: "End",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(bodyEnd);
    expect(bodyEnd.defaultPrevented).toBe(false);
    expect(screen.getByTestId("stage-box").textContent).toBe("tick 0");

    // Clicking a sibling viewer with shortcuts disabled must not advance the first viewer.
    fireEvent.mouseDown(screen.getByTestId("disabled-stage"));
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("stage-box").textContent).toBe("tick 0");

    // Focused button inside a portal must not trigger viewer shortcuts or preventDefault.
    const closeBtn = screen.getByRole("button", { name: "Close portal" });
    closeBtn.focus();
    const portalEv = new KeyboardEvent("keydown", {
      key: "End",
      bubbles: true,
      cancelable: true,
    });
    closeBtn.dispatchEvent(portalEv);
    expect(portalEv.defaultPrevented).toBe(false);
    expect(screen.getByTestId("stage-box").textContent).toBe("tick 0");

    // Clicking the stage focuses the viewer section so shortcuts work cleanly.
    fireEvent.mouseDown(screen.getByTestId("stage-box"));
    expect(document.activeElement).toBe(
      screen.getByRole("region", { name: "PortalViewer" })
    );
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(screen.getByTestId("stage-box").textContent).toBe("tick 1");
  });

  it("supports opt-in globalKeyboardShortcuts while respecting defaultPrevented", () => {
    render(
      <MatchViewer
        replay={SAMPLE_REPLAY}
        title="FullPageViewer"
        globalKeyboardShortcuts
        renderStage={({ sample }) => (
          <span data-testid="tick">{sample?.frame.tick}</span>
        )}
      />
    );

    const prevented = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    prevented.preventDefault();
    window.dispatchEvent(prevented);
    expect(screen.getByTestId("tick").textContent).toBe("0");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("tick").textContent).toBe("1");
  });

  it("resumes streamed playback at the frontier when streaming=true and lets Pause cancel auto-resume", () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      });
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        callbacks.delete(id);
      });

    try {
      const builder = new ReplayBuilder();
      builder.pushLine(
        JSON.stringify({
          format: "alica-sim-replay",
          version: 1,
          match: {
            world: { plugin: "demo_world" },
            seed: 5,
            dt: 0.1,
            duration: 2.0,
            recordEvery: 1,
            teams: [{ name: "Blue", players: [{ name: "b1", id: 1 }] }],
          },
          provenance: {
            alicaSim: { version: "0.1.0", build: "abc" },
            teams: { Blue: { plans: "aaaa", libraries: {} } },
          },
          world: { name: "demo", rulesVersion: "0.1.0" },
        })
      );
      builder.pushLine(JSON.stringify({ t: 0, tick: 0 }));

      const { rerender } = render(
        <MatchViewer
          replay={builder.snapshot()!}
          autoPlay
          loop
          streaming
          globalKeyboardShortcuts
          renderStage={({ controls }) => (
            <span data-testid="time">{controls.time.toFixed(3)}</span>
          )}
        />
      );

      // Pressing Space while still at 1 frame must not cancel pending autoPlay.
      fireEvent.keyDown(window, { key: " " });

      builder.pushLine(JSON.stringify({ t: 0.1, tick: 1 }));
      rerender(
        <MatchViewer
          replay={builder.snapshot()!}
          autoPlay
          loop
          streaming
          globalKeyboardShortcuts
          renderStage={({ controls }) => (
            <span data-testid="time">{controls.time.toFixed(3)}</span>
          )}
        />
      );
      expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();

      // Advance past t=0.1: streaming replay holds at frontier with Pause still active (no premature loop).
      for (const now of [1000, 1100, 1200]) {
        act(() => {
          const pending = Array.from(callbacks.entries());
          callbacks.clear();
          for (const [, cb] of pending) {
            cb(now);
          }
        });
      }
      expect(screen.getByTestId("time").textContent).toBe("0.100");
      expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();

      // Appending new frames resumes advancing from the frontier automatically.
      builder.pushLine(JSON.stringify({ t: 0.5, tick: 5 }));
      rerender(
        <MatchViewer
          replay={builder.snapshot()!}
          autoPlay
          loop
          streaming
          globalKeyboardShortcuts
          renderStage={({ controls }) => (
            <span data-testid="time">{controls.time.toFixed(3)}</span>
          )}
        />
      );
      for (const now of [1300, 1350]) {
        act(() => {
          const pending = Array.from(callbacks.entries());
          callbacks.clear();
          for (const [, cb] of pending) {
            cb(now);
          }
        });
      }
      expect(Number(screen.getByTestId("time").textContent)).toBeGreaterThan(
        0.1
      );

      // Explicit Pause at the frontier cancels automatic resume on future chunks.
      fireEvent.click(screen.getByRole("button", { name: "Pause" }));
      expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
      builder.pushLine(JSON.stringify({ t: 0.9, tick: 9 }));
      rerender(
        <MatchViewer
          replay={builder.snapshot()!}
          autoPlay
          loop
          streaming
          globalKeyboardShortcuts
          renderStage={({ controls }) => (
            <span data-testid="time">{controls.time.toFixed(3)}</span>
          )}
        />
      );
      expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it("does not freeze when reaching the streaming frontier and appending new frames in the same React batch", () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      });
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        callbacks.delete(id);
      });

    const flushRaf = (now: number) => {
      const pending = Array.from(callbacks.entries());
      callbacks.clear();
      for (const [, cb] of pending) {
        cb(now);
      }
    };

    try {
      const builder = new ReplayBuilder();
      builder.pushLine(
        JSON.stringify({
          format: "alica-sim-replay",
          version: 1,
          match: {
            world: { plugin: "demo_world" },
            seed: 5,
            dt: 0.1,
            duration: 2.0,
            recordEvery: 1,
            teams: [{ name: "Blue", players: [{ name: "b1", id: 1 }] }],
          },
          provenance: {
            alicaSim: { version: "0.1.0", build: "abc" },
            teams: { Blue: { plans: "aaaa", libraries: {} } },
          },
          world: { name: "demo", rulesVersion: "0.1.0" },
        })
      );
      builder.pushLine(JSON.stringify({ t: 0, tick: 0 }));
      builder.pushLine(JSON.stringify({ t: 0.1, tick: 1 }));

      const { rerender } = render(
        <MatchViewer
          replay={builder.snapshot()!}
          autoPlay
          streaming
          renderStage={({ controls }) => (
            <span data-testid="time">{controls.time.toFixed(3)}</span>
          )}
        />
      );

      // Prime lastRafNowRef.
      act(() => flushRaf(1000));

      // Reach the t=0.1 frontier AND append t=0.5 in the same act() batch.
      act(() => {
        flushRaf(1100);
        builder.pushLine(JSON.stringify({ t: 0.5, tick: 5 }));
        rerender(
          <MatchViewer
            replay={builder.snapshot()!}
            autoPlay
            streaming
            renderStage={({ controls }) => (
              <span data-testid="time">{controls.time.toFixed(3)}</span>
            )}
          />
        );
      });

      // rAF must still be scheduled and subsequent frames must advance past 0.100.
      expect(callbacks.size).toBeGreaterThan(0);
      act(() => flushRaf(1150));
      act(() => flushRaf(1200));
      expect(Number(screen.getByTestId("time").textContent)).toBeGreaterThan(
        0.1
      );
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it("supports looping and Play-to-restart on finished replays without a result trailer", () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      });
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        callbacks.delete(id);
      });

    try {
      const noResultReplay = parseReplay(
        [
          JSON.stringify({
            format: "alica-sim-replay",
            version: 1,
            match: {
              world: { plugin: "demo_world" },
              seed: 1,
              dt: 0.1,
              duration: 1.0,
              recordEvery: 1,
              teams: [{ name: "Blue", players: [{ name: "b1", id: 1 }] }],
            },
            provenance: {
              alicaSim: { version: "0.1.0", build: "abc" },
              teams: { Blue: { plans: "aaaa", libraries: {} } },
            },
            world: { name: "demo", rulesVersion: "0.1.0" },
          }),
          JSON.stringify({ t: 0, tick: 0 }),
          JSON.stringify({ t: 0.1, tick: 1 }),
        ].join("\n")
      );
      expect(noResultReplay.result).toBeNull();

      render(
        <MatchViewer
          replay={noResultReplay}
          autoPlay
          renderStage={({ controls }) => (
            <span data-testid="time">{controls.time.toFixed(3)}</span>
          )}
        />
      );

      for (const now of [1000, 1100, 1200]) {
        act(() => {
          const pending = Array.from(callbacks.entries());
          callbacks.clear();
          for (const [, cb] of pending) {
            cb(now);
          }
        });
      }
      expect(screen.getByTestId("time").textContent).toBe("0.100");
      expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();

      // Clicking Play at the end restarts from 0.000 even when result is null.
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
      expect(screen.getByTestId("time").textContent).toBe("0.000");
      expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it("does not jump off a pinned shared-timestamp frame when pressing Play (including trailing endTime)", () => {
    const dupReplay = parseReplay(
      [
        JSON.stringify({
          format: "alica-sim-replay",
          version: 1,
          match: {
            world: { plugin: "demo_world" },
            seed: 1,
            dt: 0.1,
            duration: 1.0,
            recordEvery: 1,
            teams: [{ name: "Blue", players: [{ name: "b1", id: 1 }] }],
          },
          provenance: {
            alicaSim: { version: "0.1.0", build: "abc" },
            teams: { Blue: { plans: "aaaa", libraries: {} } },
          },
          world: { name: "demo", rulesVersion: "0.1.0" },
        }),
        JSON.stringify({ t: 0, tick: 0 }),
        JSON.stringify({ t: 1.0, tick: 1 }),
        JSON.stringify({ t: 1.0, tick: 2 }),
        JSON.stringify({ result: { winner: "Blue" }, ticks: 2 }),
      ].join("\n")
    );

    render(
      <MatchViewer
        replay={dupReplay}
        renderStage={({ sample }) => (
          <span data-testid="tick">{sample?.frame.tick}</span>
        )}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Step forward" }));
    expect(screen.getByTestId("tick").textContent).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(screen.getByTestId("tick").textContent).toBe("1");
  });
});
