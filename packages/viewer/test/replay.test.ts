import { describe, expect, it } from "vitest";
import {
  ReplayBuilder,
  ReplayParseError,
  extractLiveAgentHighlights,
  parseReplay,
} from "../src/replay.js";

const HEADER = JSON.stringify({
  format: "alica-sim-replay",
  version: 1,
  match: {
    world: { plugin: "alica_football_world", params: { pitchLength: 10 } },
    seed: 42,
    dt: 0.01,
    duration: 30,
    recordEvery: 3,
    teams: [
      {
        name: "Blue",
        roleSet: "RoleSet",
        masterPlan: "Match",
        players: [{ name: "blue1", id: 1 }],
      },
      {
        name: "Red",
        roleSet: "RoleSet",
        masterPlan: "Match",
        players: [{ name: "red1", id: 2 }],
      },
    ],
  },
  provenance: {
    alicaSim: { version: "0.1.0", build: "abc1234567890" },
    world: { path: "/lib/world.so", sha256: "deadbeef" },
    teams: {
      Blue: { plans: "1111222233334444", libraries: {} },
      Red: { plans: "5555666677778888", libraries: {} },
    },
  },
  world: {
    name: "football",
    rulesVersion: "0.1.0",
    pitch: { length: 10, width: 6 },
    goalWidth: 2,
  },
});

const FRAME_0 = JSON.stringify({ t: 0, tick: 0, ball: { x: 0, y: 0 } });
const FRAME_3 = JSON.stringify({ t: 0.03, tick: 3, ball: { x: 0.5, y: 0.1 } });
const FRAME_6 = JSON.stringify({ t: 0.06, tick: 6, ball: { x: 1.0, y: 0.2 } });
const RESULT = JSON.stringify({
  result: { score: { Blue: 1, Red: 0 }, winner: "Blue" },
  ticks: 6,
});

describe("parseReplay", () => {
  it("parses a complete JSONL replay with header, frames and result", () => {
    const raw = [HEADER, FRAME_0, FRAME_3, FRAME_6, RESULT].join("\n") + "\n";
    const replay = parseReplay(raw);

    expect(replay.header.format).toBe("alica-sim-replay");
    expect(replay.header.version).toBe(1);
    expect(replay.header.world.name).toBe("football");
    expect(replay.header.world.rulesVersion).toBe("0.1.0");
    expect(replay.frames).toHaveLength(3);
    expect(replay.frames[1]).toMatchObject({ t: 0.03, tick: 3 });
    expect(replay.startTime).toBe(0);
    expect(replay.endTime).toBe(0.06);
    expect(replay.result).toEqual({
      result: { score: { Blue: 1, Red: 0 }, winner: "Blue" },
      ticks: 6,
    });
  });

  it("parses optional per-frame agentStates and extracts live plan highlights", () => {
    const frameWithAgents = JSON.stringify({
      t: 0,
      tick: 0,
      agentStates: {
        blue1: {
          role: "Striker",
          active: [
            { plan: "Match", state: "Play", task: "Attack" },
            { plan: "Offense", state: "GetBall", task: "Attack" },
            { plan: "Dribble", behaviour: true },
          ],
        },
      },
    });
    const replay = parseReplay([HEADER, frameWithAgents, RESULT].join("\n"));
    const highlights = extractLiveAgentHighlights(
      replay.frames[0],
      replay.header,
      { Blue: "#2563eb" }
    );
    expect(highlights).toEqual([
      {
        agentId: "1",
        agentName: "blue1",
        teamName: "Blue",
        role: "Striker",
        colour: "#2563eb",
        planName: "Match",
        stateName: "Play",
        taskName: "Attack",
      },
      {
        agentId: "1",
        agentName: "blue1",
        teamName: "Blue",
        role: "Striker",
        colour: "#2563eb",
        planName: "Offense",
        stateName: "GetBall",
        taskName: "Attack",
      },
    ]);
  });

  it.each([["xy"], [[{ role: "a" }]], [null]])(
    "drops a malformed agentStates value %j",
    (agentStates) => {
      const frame = JSON.stringify({ t: 0, tick: 0, agentStates });
      const replay = parseReplay([HEADER, frame, RESULT].join("\n"));
      expect(replay.frames[0]).toEqual({ t: 0, tick: 0 });
      expect(
        extractLiveAgentHighlights(replay.frames[0], replay.header)
      ).toEqual([]);
    }
  );

  it("supports UTF-8 BOM, CRLF line endings, and custom world parsers", () => {
    const raw = `\uFEFF${HEADER}\r\n\r\n${FRAME_0}\r\n${FRAME_3}\r\n${RESULT}`;
    const replay = parseReplay(raw, {
      parseWorldHeader: (w) => {
        const pitch = w.pitch as { length: number; width: number };
        return { pitchLength: pitch.length, pitchWidth: pitch.width };
      },
      parseWorldFrame: (f) => {
        const ball = f.ball as { x: number; y: number };
        return { bx: ball.x, by: ball.y };
      },
      parseWorldResult: (r) => ({ winner: String(r.winner) }),
    });

    expect(replay.header.world.pitchLength).toBe(10);
    expect(replay.frames[1]!.bx).toBe(0.5);
    expect(replay.result?.result.winner).toBe("Blue");
  });

  it("streams chunks across arbitrary line splits via ReplayBuilder", () => {
    const raw = [HEADER, FRAME_0, FRAME_3, RESULT].join("\n");
    const builder = new ReplayBuilder();
    expect(builder.snapshot()).toBeNull();

    for (let i = 0; i < raw.length; i += 17) {
      builder.pushChunk(raw.slice(i, i + 17));
    }
    const replay = builder.finish();
    expect(replay.frames).toHaveLength(2);
    expect(replay.result?.ticks).toBe(6);
  });

  it("allows incomplete replays unless requireResult is true", () => {
    const raw = [HEADER, FRAME_0, FRAME_3].join("\n");
    const replay = parseReplay(raw);
    expect(replay.result).toBeNull();
    expect(replay.frames).toHaveLength(2);

    expect(() => parseReplay(raw, { requireResult: true })).toThrow(
      ReplayParseError
    );
  });

  it("rejects empty replays, bad JSON, wrong format/version, and trailing lines after result", () => {
    expect(() => parseReplay("   \n\n")).toThrow(/line 1/i);
    expect(() => parseReplay("{bad json")).toThrow(/line 1/i);

    const wrongFormat = HEADER.replace("alica-sim-replay", "other-format");
    expect(() => parseReplay(wrongFormat)).toThrow(
      /unsupported replay format/i
    );

    const wrongVersion = HEADER.replace('"version":1', '"version":2');
    expect(() => parseReplay(wrongVersion)).toThrow(
      /unsupported replay version/i
    );

    const trailing = [HEADER, FRAME_0, RESULT, FRAME_3].join("\n");
    expect(() => parseReplay(trailing)).toThrow(/line 4.*after result/i);
  });

  it("rejects non-monotonic times or ticks and out-of-range result ticks", () => {
    const backTime = [
      HEADER,
      FRAME_3,
      JSON.stringify({ t: 0.01, tick: 4 }),
    ].join("\n");
    expect(() => parseReplay(backTime)).toThrow(/line 3.*earlier/i);

    const dupTick = [
      HEADER,
      FRAME_3,
      JSON.stringify({ t: 0.04, tick: 3 }),
    ].join("\n");
    expect(() => parseReplay(dupTick)).toThrow(/line 3.*not greater/i);

    const badResultTicks = [
      HEADER,
      FRAME_6,
      JSON.stringify({ result: {}, ticks: 5 }),
    ].join("\n");
    expect(() => parseReplay(badResultTicks)).toThrow(/line 3.*precedes/i);
  });

  it("wraps errors thrown by custom world parsers with the line number", () => {
    expect(() =>
      parseReplay([HEADER, FRAME_0].join("\n"), {
        parseWorldFrame: () => {
          throw new Error("missing ball");
        },
      })
    ).toThrow(/Replay line 2: missing ball/);
  });

  it("preserves exact 64-bit seed and player IDs even when params contain a seed key", () => {
    const rawHeader =
      '{"format":"alica-sim-replay","version":1,"match":{' +
      '"world":{"plugin":"p","params":{"seed":999,"nested":{"seed":"fake"}}},' +
      '"seed":12345678901234567891,"dt":0.01,"duration":10,"recordEvery":1,' +
      '"teams":[' +
      '{"name":"Blue","players":[{"name":"b1","id":9007199254740992}]},' +
      '{"name":"Red","players":[{"name":"r1","id":9007199254740993}]}' +
      "]}," +
      '"provenance":{"alicaSim":{"version":"0.1.0","build":"abc"},"teams":{' +
      '"Blue":{"plans":"1111","libraries":{}},' +
      '"Red":{"plans":"2222","libraries":{}}' +
      '}},"world":{"name":"w","rulesVersion":"1"}}';
    const replay = parseReplay(rawHeader);
    expect(replay.header.match.seed).toBe("12345678901234567891");
    expect(replay.header.match.teams[0]!.players[0]!.id).toBe(
      "9007199254740992"
    );
    expect(replay.header.match.teams[1]!.players[0]!.id).toBe(
      "9007199254740993"
    );
  });

  it("stores __proto__ team and library provenance as own entries", () => {
    const rawHeader =
      '{"format":"alica-sim-replay","version":1,"match":{' +
      '"world":{"plugin":"p"},"seed":1,"dt":0.01,"duration":10,"recordEvery":1,' +
      '"teams":[{"name":"__proto__","players":[{"name":"p1","id":1}]}]},' +
      '"provenance":{"alicaSim":{"version":"0.1.0","build":"abc"},"teams":{' +
      '"__proto__":{"plans":"deadbeefcafebabe","libraries":{"__proto__":{"path":"/lib.so","sha256":"abcd"}}}' +
      '}},"world":{"name":"w","rulesVersion":"1"}}';
    const replay = parseReplay(rawHeader);
    expect(Object.keys(replay.header.provenance.teams)).toEqual(["__proto__"]);
    expect(replay.header.provenance.teams["__proto__"]!.plans).toBe(
      "deadbeefcafebabe"
    );
    expect(
      Object.keys(replay.header.provenance.teams["__proto__"]!.libraries)
    ).toEqual(["__proto__"]);
    expect(
      replay.header.provenance.teams["__proto__"]!.libraries["__proto__"]!
        .sha256
    ).toBe("abcd");
  });
});
