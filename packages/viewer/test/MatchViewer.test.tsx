import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MatchViewer } from "../src/MatchViewer.js";
import { parseReplay } from "../src/replay.js";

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

  it("supports keyboard stepping and speed selection", () => {
    render(
      <MatchViewer
        replay={SAMPLE_REPLAY}
        renderStage={({ sample, controls }) => (
          <div>
            <span data-testid="tick">{sample?.frame.tick}</span>
            <span data-testid="speed">{controls.speed}</span>
          </div>
        )}
      />
    );

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("tick").textContent).toBe("1");

    fireEvent.keyDown(window, { key: "End" });
    expect(screen.getByTestId("tick").textContent).toBe("2");

    fireEvent.keyDown(window, { key: "Home" });
    expect(screen.getByTestId("tick").textContent).toBe("0");

    fireEvent.keyDown(window, { key: "]" });
    expect(screen.getByTestId("speed").textContent).toBe("2");

    fireEvent.keyDown(window, { key: "[" });
    expect(screen.getByTestId("speed").textContent).toBe("1");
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
        renderStage={({ sample }) => (
          <div data-testid="stage">{String(sample?.frame.label)}</div>
        )}
      />
    );

    fireEvent.keyDown(window, { key: "End" });
    expect(screen.getByTestId("stage").textContent).toBe("goal");

    rerender(
      <MatchViewer
        replay={secondReplay}
        renderStage={({ sample }) => (
          <div data-testid="stage">{String(sample?.frame.label)}</div>
        )}
      />
    );
    expect(screen.getByTestId("stage").textContent).toBe("second-start");
  });
});
