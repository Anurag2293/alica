import { describe, expect, it } from "vitest";

import {
  addBlackboardKey,
  addChildToState,
  addState,
  addTransition,
  buildHierarchy,
  buildPlanDataFlow,
  buildUsageIndex,
  checkProjectClient,
  computeAutoLayout,
  deleteState,
  extractStatesToSubplan,
  parseAlicaYaml,
  renameElementProjectWide,
  renameState,
  serializeProjectToYaml,
  setChildInMapping,
  traceKeyAcrossHierarchy,
} from "../src/index";

const MULTI_LEVEL_YAML = `
task_repository:
  tasks: [Play, Attack, Support]

condition_repository:
  conditions:
    InRange:
      blackboard:
        limit: double
      expr: "global.ball_dist < limit"

behaviours:
  Shoot:
    library: football_behaviours
    frequency: 30
    implementation: Shoot
    blackboard:
      power: { type: double, default: "1.0" }
      aim_x: { type: double, default: "0.0" }
      target_id: { type: int64, access: output, default: "-1" }
  Dribble:
    library: football_behaviours
    frequency: 30
    implementation: Dribble

plans:
  Match:
    master: true
    blackboard:
      team_shot_range: { type: double, default: "10.0" }
      chosen_target: { type: int64, default: "-1" }
    entryPoints:
      - { task: Play, state: Playing }
    states:
      Playing:
        - AttackPlan:
            in: { shot_range: team_shot_range }
            out: { chosen_target: last_target }
      Fallback:
        - AttackPlan:
            in: { shot_range: team_shot_range }
    transitions:
      - Playing -> Fallback: { expr: "global.ball_in_own_half" }

  AttackPlan:
    blackboard:
      shot_range: { type: double, default: "9.0" }
      last_target: { type: int64, default: "-1" }
    entryPoints:
      - { task: Attack, state: BuildUp, min: 0, max: 1 }
    states:
      BuildUp: [Dribble]
      Shooting:
        - Shoot:
            in: { aim_x: shot_range, power: { value: 0.9 } }
            out: { last_target: target_id }
    transitions:
      - BuildUp -> Shooting:
          condition: InRange
          in: { limit: shot_range }
    synchronisations:
      sync_shot:
        transitions: ["BuildUp -> Shooting"]
        syncTimeout: 1000
        talkTimeout: 50

roleset:
  roles:
    Striker:
      priorities: { Play: 0.9, Attack: 0.95, Support: 0.3 }
`;

describe("@alica/designer model, dataflow, and operations", () => {
  it("parses ALICA YAML, computes hierarchy/reuse, and round-trips cleanly", () => {
    const { project, error } = parseAlicaYaml(MULTI_LEVEL_YAML);
    expect(error).toBeNull();
    expect(project).not.toBeNull();

    const hierarchy = buildHierarchy(project!);
    expect(hierarchy).toHaveLength(1);
    expect(hierarchy[0]!.planName).toBe("Match");
    expect(hierarchy[0]!.children.map((c) => c.planName)).toEqual([
      "AttackPlan",
    ]);
    expect(hierarchy[0]!.children[0]!.usedCount).toBe(2);

    const usage = buildUsageIndex(project!);
    expect(usage.planUseCount["AttackPlan"]).toBe(2);
    expect(usage.usedIn["condition:InRange"]).toEqual([
      "AttackPlan (BuildUp -> Shooting)",
    ]);

    expect(checkProjectClient(project!)).toEqual([]);

    const yamlOut = serializeProjectToYaml(project!);
    const reparsed = parseAlicaYaml(yamlOut);
    expect(reparsed.error).toBeNull();
    expect(Object.keys(reparsed.project!.plans)).toEqual([
      "Match",
      "AttackPlan",
    ]);
    expect(
      reparsed.project!.plans["AttackPlan"]!.synchronisations["sync_shot"]!
        .transitions
    ).toEqual(["BuildUp -> Shooting"]);
  });

  it("traces blackboard keys up and down the hierarchy and flags type mismatches", () => {
    const { project } = parseAlicaYaml(MULTI_LEVEL_YAML);
    const df = buildPlanDataFlow(project!, "AttackPlan");
    expect(df.planKeys.map((k) => k.name)).toEqual([
      "shot_range",
      "last_target",
    ]);
    expect(df.wires.every((w) => !w.mismatch)).toBe(true);

    const hops = traceKeyAcrossHierarchy(project!, "AttackPlan", "shot_range");
    // Traces UP to Match.team_shot_range and DOWN to Shoot.aim_x & InRange.limit
    expect(
      hops.some(
        (h) =>
          h.direction === "up" &&
          h.toName === "Match" &&
          h.toKey === "team_shot_range"
      )
    ).toBe(true);
    expect(
      hops.some(
        (h) =>
          h.direction === "down" && h.toName === "Shoot" && h.toKey === "aim_x"
      )
    ).toBe(true);
    expect(
      hops.some(
        (h) =>
          h.direction === "down" &&
          h.toName === "InRange" &&
          h.toKey === "limit"
      )
    ).toBe(true);

    // Inject a type mismatch (int64 key mapped into double aim_x)
    const mismatched = setChildInMapping(
      project!,
      "AttackPlan",
      "Shooting",
      0,
      "aim_x",
      {
        kind: "key",
        key: "last_target",
      }
    );
    const dfBad = buildPlanDataFlow(mismatched, "AttackPlan");
    expect(dfBad.wires.some((w) => w.mismatch && w.targetKey === "aim_x")).toBe(
      true
    );
    const findings = checkProjectClient(mismatched);
    expect(findings.some((f) => f.code === "key-type-mismatch")).toBe(true);
  });

  it("applies D2 editing operations immutably including rename, project-wide rename, and subplan extraction", () => {
    const { project } = parseAlicaYaml(MULTI_LEVEL_YAML);
    let p = addState(project!, "AttackPlan", "Recover");
    p = addChildToState(p, "AttackPlan", "Recover", "Dribble");
    p = addTransition(p, "AttackPlan", {
      from: "Shooting",
      to: "Recover",
      expr: "any_child_success()",
      in: {},
      out: {},
    });
    p = addBlackboardKey(p, "AttackPlan", {
      name: "retry_count",
      type: "int64",
      default: "0",
    });

    // Rename state updates transitions, entry points, and synchronisations
    p = renameState(p, "AttackPlan", "BuildUp", "Advance");
    expect(p.plans["AttackPlan"]!.entryPoints[0]!.state).toBe("Advance");
    expect(
      p.plans["AttackPlan"]!.synchronisations["sync_shot"]!.transitions
    ).toEqual(["Advance -> Shooting"]);

    // Project-wide rename updates references across parent plans
    p = renameElementProjectWide(p, "plan", "AttackPlan", "OffensePlan");
    expect(p.plans["OffensePlan"]).toBeDefined();
    expect(p.plans["AttackPlan"]).toBeUndefined();
    expect(p.plans["Match"]!.states["Playing"]!.children[0]!.ref).toBe(
      "OffensePlan"
    );

    // Extract states into a new subplan
    p = extractStatesToSubplan(
      p,
      "OffensePlan",
      ["Shooting", "Recover"],
      "FinishSub",
      "FinishTask"
    );
    expect(p.plans["FinishSub"]).toBeDefined();
    expect(Object.keys(p.plans["FinishSub"]!.states)).toEqual([
      "Shooting",
      "Recover",
    ]);
    expect(p.plans["OffensePlan"]!.states["FinishSub"]!.children[0]!.ref).toBe(
      "FinishSub"
    );

    // Delete state cleans transitions
    p = deleteState(p, "FinishSub", "Recover");
    expect(p.plans["FinishSub"]!.transitions).toHaveLength(0);

    const layout = computeAutoLayout(p.plans["OffensePlan"]!);
    expect(layout.states["Advance"]).toBeDefined();
    expect(layout.states["FinishSub"]).toBeDefined();
  });
});
