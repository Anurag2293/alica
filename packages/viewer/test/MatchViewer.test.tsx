import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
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
});
