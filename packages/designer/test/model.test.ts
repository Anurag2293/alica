import { describe, expect, it } from "vitest";

import FOOTBALL_YAML from "./fixtures/football.alica.yaml?raw";

import {
  ALICA_INT_MAX,
  addBlackboardKey,
  addChildToState,
  addEntryPoint,
  addState,
  addTransition,
  autoArrangePlan,
  buildHierarchy,
  buildPlanDataFlow,
  buildUsageIndex,
  childRefFor,
  checkProjectClient,
  computeAutoLayout,
  deleteEntryPoint,
  deleteState,
  deleteTransition,
  extractStatesToSubplan,
  moveStateNode,
  parseAlicaYaml,
  parseLayoutYaml,
  renameElementProjectWide,
  renameState,
  serializeLayoutYaml,
  serializeProjectToYaml,
  setChildInMapping,
  traceKeyAcrossHierarchy,
  updateRolePriority,
  updateTransition,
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
    expect(yamlOut).toBe(MULTI_LEVEL_YAML);
  });

  it("preserves football.alica.yaml losslessly with exact alicaplan defaults and terminal states", () => {
    const { project, error } = parseAlicaYaml(FOOTBALL_YAML);
    expect(error).toBeNull();
    expect(project).not.toBeNull();

    // Exact alicaplan defaults
    const offenseSupport = project!.plans["Offense"]!.entryPoints.find(
      (e) => e.task === "Support"
    );
    expect(offenseSupport?.max).toBe(ALICA_INT_MAX);
    const matchKeep = project!.plans["Match"]!.entryPoints.find(
      (e) => e.task === "Keep"
    );
    expect(matchKeep?.max).toBe(1);
    expect(
      project!.plans["Offense"]!.synchronisations["pass"]!.syncTimeout
    ).toBe(10000);
    expect(project!.behaviours["Kick"]!.implementation).toBe("");

    // Unnamed keyword terminal states (`success: null`, `failure: null`)
    expect(project!.plans["Shoot"]!.states["success"]!.terminal).toBe(
      "success"
    );
    expect(project!.plans["Shoot"]!.states["failure"]!.terminal).toBe(
      "failure"
    );
    // Cannot add a child to a terminal state
    const afterTerminalAttempt = addChildToState(
      project!,
      "Shoot",
      "success",
      "Kick"
    );
    expect(afterTerminalAttempt).toBe(project);

    // No-op round trip is byte-identical
    expect(serializeProjectToYaml(project!)).toBe(FOOTBALL_YAML);

    // Surgical edit preserves untouched comments, omitted max, syncTimeout, null terminals, and compact flow arrays
    const edited = addState(project!, "Match", "Overtime");
    const editedYaml = serializeProjectToYaml(edited);
    expect(editedYaml).toContain("Overtime: []");
    expect(editedYaml).toContain("PassToMate: [Kick]");
    expect(editedYaml).not.toContain("[ Kick ]");
    expect(editedYaml).toContain("success: null");
    expect(editedYaml).toContain("failure: null");
    expect(editedYaml).not.toContain("syncTimeout: 3000");
    expect(
      edited.plans["Offense"]!.entryPoints.find((e) => e.task === "Support")!
        .max
    ).toBe(ALICA_INT_MAX);
    expect(
      edited.plans["Match"]!.entryPoints.find((e) => e.task === "Keep")!.max
    ).toBe(1);
    expect(edited.behaviours["Kick"]!.implementation).toBe("");
  });

  it("preserves 64-bit IDs, unknown fields, comments, mapped tasks, and qualified refs on edits", () => {
    const richYaml = `# Top-level comment
library: custom_lib

task_repository:
  name: MainTasks
  id: 9007199254740991
  tasks:
    - Attack:
        id: 9007199254740992
        comment: "Primary attack"

condition_repository:
  name: MainConds
  conditions:
    Ready:
      id: 9007199254740994
      conditionString: "x > 0"
      expr: "true"

behaviours:
  Kick:
    id: 9007199254740995
    library: football_behaviours
    inheritBlackboard: true

plantypes:
  Choice:
    id: 9007199254740996
    plans:
      - Shoot.pml#9007199254740993:
          activated: true
          name: "primary"

plans:
  Match:
    id: 9007199254740997
    master: true
    inheritBlackboard: true
    entryPoints:
      - { task: MainTasks/Attack, state: Active }
    states:
      Active:
        - Shoot.pml#9007199254740993
    transitions:
      - Active -> Active: MainConds/Ready

  Shoot:
    id: 9007199254740993
    entryPoints:
      - { task: Attack, state: Aim }
    states:
      Aim: [Kick.beh]
      success: null
    transitions:
      - Aim -> success: MainConds/Ready

roleset:
  name: MainRoles
  roles:
    Striker:
      priorities:
        MainTasks/Attack: 0.9
`;
    const { project, error } = parseAlicaYaml(richYaml);
    expect(error).toBeNull();
    expect(project!.tasks).toEqual(["Attack"]);
    expect(project!.plantypes["Choice"]!.plans).toEqual([
      "Shoot.pml#9007199254740993",
    ]);
    expect(checkProjectClient(project!)).toEqual([]);

    // Rename Shoot -> Fire and slash-qualified repo refs: preserves .pml#9007199254740993, comments, 64-bit IDs, inheritBlackboard!
    let next = renameElementProjectWide(project!, "plan", "Shoot", "Fire");
    next = renameElementProjectWide(next, "task", "Attack", "Strike");
    next = renameElementProjectWide(next, "condition", "Ready", "Prepared");
    next = renameElementProjectWide(next, "behaviour", "Kick", "Boot");

    const out = serializeProjectToYaml(next);
    expect(out).toContain("# Top-level comment");
    expect(out).toContain("id: 9007199254740993");
    expect(out).toContain("id: 9007199254740992");
    expect(out).toContain("inheritBlackboard: true");
    expect(out).toContain('conditionString: "x > 0"');
    expect(out).toContain("Fire.pml#9007199254740993");
    expect(out).toContain("activated: true");
    expect(out).toContain("MainTasks/Strike");
    expect(out).toContain("MainConds/Prepared");
    expect(out).toContain("Boot.beh");
    expect(checkProjectClient(next)).toEqual([]);

    // Updating priority for a slash-qualified task edits the existing key in place (no duplicate bare key)
    const updatedPrio = updateRolePriority(next, "Striker", "Strike", 0.5);
    const prioYaml = serializeProjectToYaml(updatedPrio);
    expect(prioYaml).toContain("MainTasks/Strike: 0.5");
    expect(prioYaml).not.toMatch(/^\s+Strike:/m);
  });

  it("applies std::any compatibility on the target end for both in and out mappings", () => {
    const anyYaml = `
task_repository:
  tasks: [Play]
plantypes:
  Choice:
    plans: [Child]
plans:
  Root:
    master: true
    blackboard:
      any_parent: std::any
      int_parent: int64
    entryPoints:
      - { task: Play, state: S1 }
    states:
      S1:
        - Choice:
            out:
              any_parent: int_child
              int_parent: any_child
  Child:
    blackboard:
      int_child: int64
      any_child: std::any
    entryPoints:
      - { task: Play, state: S2 }
    states:
      S2: []
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
    const { project } = parseAlicaYaml(anyYaml);
    const findings = checkProjectClient(project!);
    // Child.int_child -> Root.any_parent is VALID; Child.any_child -> Root.int_parent is INVALID!
    expect(findings.filter((f) => f.code === "key-type-mismatch")).toHaveLength(
      1
    );
    expect(findings[0]!.message).toContain("any_child");
    const df = buildPlanDataFlow(project!, "Root");
    const goodWire = df.wires.find((w) => w.parentKey === "any_parent")!;
    const badWire = df.wires.find((w) => w.parentKey === "int_parent")!;
    expect(goodWire.mismatch).toBe(false);
    expect(badWire.mismatch).toBe(true);
  });

  it("handles __proto__, constructor, and toString keys safely everywhere", () => {
    const protoYaml = `
task_repository:
  tasks: [Play]
behaviours:
  constructor:
    blackboard:
      __proto__: double
      toString: double
plans:
  __proto__:
    master: true
    blackboard:
      __proto__: double
      toString: double
    entryPoints:
      - { task: Play, state: __proto__ }
    states:
      __proto__:
        - constructor:
            in: { __proto__: __proto__, toString: toString }
    transitions:
      - __proto__ -> __proto__: constructor
roleset:
  roles:
    toString:
      priorities: { Play: 1.0 }
`;
    const { project, error } = parseAlicaYaml(protoYaml);
    expect(error).toBeNull();
    expect(Object.keys(project!.plans)).toEqual(["__proto__"]);
    expect(Object.keys(project!.plans["__proto__"]!.states)).toEqual([
      "__proto__",
    ]);

    const hierarchy = buildHierarchy(project!);
    expect(hierarchy[0]!.planName).toBe("__proto__");

    const df = buildPlanDataFlow(project!, "__proto__");
    expect(df.wires).toHaveLength(2);
    expect(df.wires.every((w) => !w.mismatch)).toBe(true);

    // Unknown condition named "constructor" MUST be flagged (not masked by Object.prototype.constructor)
    const findings = checkProjectClient(project!);
    expect(findings.some((f) => f.code === "unknown-condition")).toBe(true);

    // Unknown entry state named "constructor" MUST be flagged
    const badEpYaml = `
task_repository:
  tasks: [Play]
plans:
  Root:
    master: true
    entryPoints:
      - { task: Play, state: constructor }
    states:
      Real: []
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
    const badEp = parseAlicaYaml(badEpYaml).project!;
    expect(
      checkProjectClient(badEp).some((f) => f.code === "unknown-entry-state")
    ).toBe(true);
  });

  it("tracks synchronisation membership by transition ID across parallel edges", () => {
    const parallelYaml = `
task_repository:
  tasks: [Play]
condition_repository:
  conditions:
    C1: { expr: "true" }
    C2: { expr: "false" }
plans:
  Root:
    master: true
    entryPoints:
      - { task: Play, state: A }
    states:
      A: []
      B: []
      C: []
    transitions:
      - A -> B: C1
      - A -> B: C2
    synchronisations:
      sync_second:
        transitions: ["A -> B #2"]
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
    const { project } = parseAlicaYaml(parallelYaml);
    const root = project!.plans["Root"]!;
    expect(root.transitions.map((t) => t.key)).toEqual(["A -> B", "A -> B #2"]);
    expect(root.synchronisations["sync_second"]!.transitionIds).toEqual([
      "tr_1",
    ]);

    // Deleting the FIRST A -> B renumbers the surviving edge to "A -> B" and updates sync_second!
    const afterDeleteFirst = deleteTransition(project!, "Root", "tr_0");
    expect(
      afterDeleteFirst.plans["Root"]!.synchronisations["sync_second"]!
        .transitions
    ).toEqual(["A -> B"]);
    expect(
      checkProjectClient(afterDeleteFirst).filter((f) => f.severity === "error")
    ).toEqual([]);

    // Retargeting the FIRST A -> B to A -> C also renumbers the second to "A -> B"!
    const afterRetargetFirst = updateTransition(project!, "Root", "tr_0", {
      to: "C",
    });
    expect(
      afterRetargetFirst.plans["Root"]!.synchronisations["sync_second"]!
        .transitions
    ).toEqual(["A -> B"]);
    expect(checkProjectClient(afterRetargetFirst)).toEqual([]);

    // Editing an unrelated transition preserves comments on unchanged sync memberships!
    const commentedSyncYaml = `
task_repository:
  tasks: [Play]
condition_repository:
  conditions:
    C1: { expr: "true" }
    C2: { expr: "false" }
plans:
  Root:
    master: true
    entryPoints:
      - { task: Play, state: A }
    states:
      A: []
      B: []
      C: []
    transitions:
      - A -> B: C1
      - B -> C: C2
    synchronisations:
      pass:
        transitions:
          - A -> B # pass leg
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
    const commentedProj = parseAlicaYaml(commentedSyncYaml).project!;
    const afterUnrelated = updateTransition(commentedProj, "Root", "tr_1", {
      condition: "C1",
    });
    expect(serializeProjectToYaml(afterUnrelated)).toContain("# pass leg");
  });

  it("traces blackboard keys through compiler-valid plantype candidates without false mismatches", () => {
    const ptYaml = `
task_repository:
  tasks: [Play]
behaviours:
  Work:
    blackboard:
      k: double
plantypes:
  Choice:
    plans: [Child]
plans:
  Root:
    master: true
    blackboard:
      k: double
    entryPoints:
      - { task: Play, state: S1 }
    states:
      S1:
        - Choice:
            in: { k: k }
  Child:
    blackboard:
      k: double
    entryPoints:
      - { task: Play, state: S2 }
    states:
      S2:
        - Work:
            in: { k: k }
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
    const { project } = parseAlicaYaml(ptYaml);
    expect(checkProjectClient(project!)).toEqual([]);
    const df = buildPlanDataFlow(project!, "Root");
    expect(df.wires).toHaveLength(1);
    expect(df.wires[0]!.mismatch).toBe(false);

    const down = traceKeyAcrossHierarchy(project!, "Root", "k");
    expect(down.every((h) => !h.typeMismatch)).toBe(true);
    expect(
      down.some(
        (h) =>
          h.direction === "down" &&
          h.toKind === "plantype" &&
          h.toName === "Choice"
      )
    ).toBe(true);
    expect(
      down.some(
        (h) =>
          h.direction === "down" && h.toKind === "plan" && h.toName === "Child"
      )
    ).toBe(true);
    expect(
      down.some(
        (h) =>
          h.direction === "down" &&
          h.toKind === "behaviour" &&
          h.toName === "Work"
      )
    ).toBe(true);

    const up = traceKeyAcrossHierarchy(project!, "Child", "k");
    expect(up.every((h) => !h.typeMismatch)).toBe(true);
    expect(
      up.some(
        (h) =>
          h.direction === "up" &&
          h.toKind === "plantype" &&
          h.toName === "Choice"
      )
    ).toBe(true);
    expect(
      up.some(
        (h) =>
          h.direction === "up" && h.toKind === "plan" && h.toName === "Root"
      )
    ).toBe(true);
  });

  it("keys duplicate entry points distinctly and round-trips .layout.yaml sidecars", () => {
    const dupEpYaml = `
task_repository:
  tasks: [Attack]
plans:
  Root:
    master: true
    entryPoints:
      - { task: Attack, state: A }
      - { task: Attack, state: B }
    states:
      A: []
      B: []
roleset:
  roles:
    R: { priorities: { Attack: 1.0 } }
`;
    const { project } = parseAlicaYaml(dupEpYaml);
    const root = project!.plans["Root"]!;
    expect(root.entryPoints.map((e) => e.key)).toEqual(["Attack", "Attack #2"]);
    const layout = computeAutoLayout(root);
    expect(layout.entryPoints["Attack"]).toBeDefined();
    expect(layout.entryPoints["Attack #2"]).toBeDefined();
    expect(layout.entryPoints["Attack"]!.y).not.toBe(
      layout.entryPoints["Attack #2"]!.y
    );

    const layoutText = serializeLayoutYaml({ Root: layout });
    expect(layoutText).toContain("Attack #2");
    const reparsed = parseLayoutYaml(layoutText);
    expect(reparsed.error).toBeNull();
    expect(reparsed.layout!["Root"]!.entryPoints["Attack #2"]).toEqual(
      layout.entryPoints["Attack #2"]
    );
  });

  it("validates collisions and sync cuts and forwards blackboard keys on extractStatesToSubplan", () => {
    const { project } = parseAlicaYaml(FOOTBALL_YAML);

    // Extracting GetBall from Offense preserves hand-placed Finish coordinates, rewires pass sync, AND forwards goal_x/goal_y!
    const placed = moveStateNode(project!, "Offense", "Finish", {
      x: 700,
      y: 840,
    });
    const extracted = extractStatesToSubplan(
      placed,
      "Offense",
      ["GetBall"],
      "GetBallSub",
      "AdvanceTask"
    );
    expect(extracted).not.toBe(placed);
    expect(extracted.plans["GetBallSub"]).toBeDefined();
    expect(Object.keys(extracted.plans["GetBallSub"]!.blackboard)).toEqual(
      expect.arrayContaining(["goal_x", "goal_y"])
    );
    expect(
      extracted.plans["Offense"]!.synchronisations["pass"]!.transitions
    ).toContain("GetBallSub -> PassToMate");
    expect(extracted.layout["Offense"]!.states["Finish"]).toEqual({
      x: 700,
      y: 840,
    });
    expect(checkProjectClient(extracted)).toEqual([]);

    // Extracting multiple entry-point initial states (GetBall + GetOpen) OR multiple
    // distinct entry routes (PassToMate + Receiving, GetBall + Receiving) must be rejected!
    expect(
      extractStatesToSubplan(
        project!,
        "Offense",
        ["GetBall", "GetOpen"],
        "Acquire",
        "AdvanceTask"
      )
    ).toBe(project);
    expect(
      extractStatesToSubplan(
        project!,
        "Offense",
        ["PassToMate", "Receiving"],
        "MidCut",
        "AdvanceTask"
      )
    ).toBe(project);
    expect(
      extractStatesToSubplan(
        project!,
        "Offense",
        ["GetBall", "Receiving"],
        "SplitCut",
        "AdvanceTask"
      )
    ).toBe(project);

    // Renaming a state renames sidecar transition bend points (preserving fractional coords & after Auto-arrange)!
    const layoutWithBend = `
Offense:
  states:
    GetBall: [100, 100]
  transitions:
    GetBall -> PassToMate: [[150.5, 150.25]]
`;
    const withBend = parseAlicaYaml(FOOTBALL_YAML, layoutWithBend).project!;
    const afterArrange = autoArrangePlan(withBend, "Offense");
    const afterRename = renameState(afterArrange, "Offense", "GetBall", "Grab");
    const nextLayoutYaml = serializeLayoutYaml(
      afterRename.layout,
      layoutWithBend
    );
    expect(nextLayoutYaml).toContain("Grab -> PassToMate: [[150.5, 150.25]]");
    expect(nextLayoutYaml).not.toContain("GetBall -> PassToMate");

    // Collision with an unselected parent state ('GetOpen') must be rejected!
    const collision = extractStatesToSubplan(
      project!,
      "Offense",
      ["GetBall"],
      "GetOpen",
      "AdvanceTask"
    );
    expect(collision).toBe(project);

    // Cut that splits a synchronisation across parent and child must be rejected!
    const splitSyncYaml = `
task_repository:
  tasks: [Play]
plans:
  Root:
    master: true
    entryPoints:
      - { task: Play, state: A }
    states:
      A: []
      B: []
      C: []
    transitions:
      - A -> B: { expr: "true" }
      - B -> C: { expr: "true" }
    synchronisations:
      s:
        transitions: ["A -> B", "B -> C"]
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
    const splitProj = parseAlicaYaml(splitSyncYaml).project!;
    // Selecting A and B makes A -> B internal and B -> C boundary -> splits sync s -> rejected!
    expect(
      extractStatesToSubplan(splitProj, "Root", ["A", "B"], "Sub", "Play")
    ).toBe(splitProj);
    // Selecting A, B, C makes both internal -> moves sync s into Sub!
    const allMoved = extractStatesToSubplan(
      splitProj,
      "Root",
      ["A", "B", "C"],
      "Sub",
      "Play"
    );
    expect(allMoved.plans["Sub"]!.synchronisations["s"]!.transitions).toEqual([
      "A -> B",
      "B -> C",
    ]);
    expect(Object.keys(allMoved.plans["Root"]!.synchronisations)).toEqual([]);
    expect(checkProjectClient(allMoved)).toEqual([]);
  });

  it("traces blackboard keys up/down and applies D2 operations cleanly", () => {
    const { project } = parseAlicaYaml(MULTI_LEVEL_YAML);
    const df = buildPlanDataFlow(project!, "AttackPlan");
    expect(df.planKeys.map((k) => k.name)).toEqual([
      "shot_range",
      "last_target",
    ]);
    expect(df.wires.every((w) => !w.mismatch)).toBe(true);

    const hops = traceKeyAcrossHierarchy(project!, "AttackPlan", "shot_range");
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
    expect(
      buildPlanDataFlow(mismatched, "AttackPlan").wires.some((w) => w.mismatch)
    ).toBe(true);
    expect(
      checkProjectClient(mismatched).some((f) => f.code === "key-type-mismatch")
    ).toBe(true);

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
    p = renameState(p, "AttackPlan", "BuildUp", "Advance");
    expect(p.plans["AttackPlan"]!.entryPoints[0]!.state).toBe("Advance");
    expect(
      p.plans["AttackPlan"]!.synchronisations["sync_shot"]!.transitions
    ).toEqual(["Advance -> Shooting"]);
    p = renameElementProjectWide(p, "plan", "AttackPlan", "OffensePlan");
    expect(p.plans["Match"]!.states["Playing"]!.children[0]!.ref).toBe(
      "OffensePlan"
    );
    p = deleteState(p, "OffensePlan", "Recover");
    expect(p.plans["OffensePlan"]!.states["Recover"]).toBeUndefined();
  });

  it("traces up into a std::any receiver without false mismatches", () => {
    const module = (child: string, rootType: string) => `
task_repository:
  tasks: [Play]
plantypes:
  Choice:
    plans: [Child, Other]
plans:
  Root:
    master: true
    blackboard:
      k: ${rootType}
    entryPoints:
      - { task: Play, state: S1 }
    states:
      S1:
        - ${child}:
            out: { k: k }
  Child:
    blackboard:
      k: int64
    entryPoints:
      - { task: Play, state: S2 }
    states:
      S2: []
  Other:
    blackboard:
      k: double
    entryPoints:
      - { task: Play, state: S3 }
    states:
      S3: []
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
    const traceUp = (yaml: string, plan: string) =>
      traceKeyAcrossHierarchy(parseAlicaYaml(yaml).project!, plan, "k")
        .filter((h) => h.direction === "up")
        .map((h) => [h.toName, h.typeMismatch]);

    const plain = module("Other", "std::any");
    expect(checkProjectClient(parseAlicaYaml(plain).project!)).toEqual([]);
    expect(traceUp(plain, "Other")).toEqual([["Root", false]]);

    const choice = module("Choice", "std::any");
    expect(checkProjectClient(parseAlicaYaml(choice).project!)).toEqual([]);
    for (const plan of ["Child", "Other"]) {
      expect(traceUp(choice, plan)).toEqual([
        ["Choice", false],
        ["Root", false],
      ]);
    }

    // A real mismatch is still flagged, on the hop into the receiver.
    expect(traceUp(module("Other", "int64"), "Other")).toEqual([
      ["Root", true],
    ]);
    expect(traceUp(module("Choice", "int64"), "Other")).toEqual([
      ["Choice", false],
      ["Root", true],
    ]);
  });

  it("keeps the inline comment on bend points through state renames", () => {
    const layoutText = `Offense:
  states:
    GetBall: [100, 100]
  transitions:
    GetBall -> PassToMate: [[150.5, 150.25]] # moved bend
`;
    const original = parseAlicaYaml(FOOTBALL_YAML, layoutText).project!;
    const grab = renameState(original, "Offense", "GetBall", "Grab");
    const grabText = serializeLayoutYaml(grab.layout, layoutText);
    expect(grabText).toContain(
      "Grab -> PassToMate: [[150.5, 150.25]] # moved bend"
    );
    expect(grabText).not.toContain("GetBall");

    // A second rename keeps it too, whether or not the first one was saved.
    const fetch = renameState(grab, "Offense", "Grab", "Fetch");
    for (const savedText of [grabText, layoutText]) {
      expect(serializeLayoutYaml(fetch.layout, savedText)).toContain(
        "Fetch -> PassToMate: [[150.5, 150.25]] # moved bend"
      );
    }
  });

  it("rejects extracting states whose exits read a child outcome", () => {
    const football = parseAlicaYaml(FOOTBALL_YAML).project!;
    expect(
      extractStatesToSubplan(
        football,
        "Offense",
        ["Receiving", "Finish"],
        "Sub",
        "Attack"
      )
    ).toBe(football);

    const extractWithGuard = (guard: string) => {
      const { project } = parseAlicaYaml(`
task_repository:
  tasks: [Play]
condition_repository:
  name: Conds
  conditions:
    AnyChildFailure: { library: alica_standard_library }
    AllChildSuccess: { library: alica_standard_library }
    ShotDone: { expr: "child_success('Shoot')" }
behaviours:
  Shoot: {}
plans:
  Root:
    master: true
    entryPoints:
      - { task: Play, state: A }
    states:
      A: [Shoot]
      B: []
    transitions:
      - A -> B: ${guard}
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`);
      const next = extractStatesToSubplan(
        project!,
        "Root",
        ["A"],
        "Sub",
        "Play"
      );
      return next === project ? "rejected" : "extracted";
    };
    for (const guard of [
      "Conds/AnyChildFailure",
      "AllChildSuccess",
      "ShotDone",
      '{ expr: "any_child_success() || state_time() >= 2.0" }',
      '{ expr: "all_child_failure()" }',
      "{ expr: \"child_failure('Shoot')\" }",
    ]) {
      expect([guard, extractWithGuard(guard)]).toEqual([guard, "rejected"]);
    }
    expect(extractWithGuard('{ expr: "state_time() >= 2.0" }')).toBe(
      "extracted"
    );
  });

  it("accepts any plan key type for a std::any condition key", () => {
    const { project } = parseAlicaYaml(`
task_repository:
  tasks: [Play]
condition_repository:
  conditions:
    Check:
      library: conditions
      blackboard: { v: std::any, d: double }
plans:
  Root:
    master: true
    blackboard: { k: double, any: std::any }
    entryPoints:
      - { task: Play, state: A }
    states:
      A: []
      B: []
    transitions:
      - A -> B: { condition: Check, in: { v: k, d: any } }
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`);
    const findings = checkProjectClient(project!);
    expect(findings.map((f) => f.code)).toEqual(["key-type-mismatch"]);
    expect(findings[0]!.message).toContain("'any' (std::any)");
    expect(
      buildPlanDataFlow(project!, "Root").wires.map((w) => [
        w.targetKey,
        w.mismatch,
      ])
    ).toEqual([
      ["v", false],
      ["d", true],
    ]);
    const trace = (key: string) =>
      traceKeyAcrossHierarchy(project!, "Root", key).map((h) => h.typeMismatch);
    expect(trace("k")).toEqual([false]);
    expect(trace("any")).toEqual([true]);
  });

  it("rejects renames that make a child reference ambiguous", () => {
    const { project } = parseAlicaYaml(FOOTBALL_YAML);
    const behaviour = Object.keys(project!.behaviours)[0]!;
    expect(
      renameElementProjectWide(project!, "plan", "Offense", behaviour)
    ).toBe(project);
    expect(
      renameElementProjectWide(project!, "behaviour", behaviour, "Offense")
    ).toBe(project);
  });

  const codes = (project: ReturnType<typeof parseAlicaYaml>["project"]) =>
    checkProjectClient(project!).map((f) => f.code);

  it("leaves an unreadable layout sidecar as it is", () => {
    const { project } = parseAlicaYaml(FOOTBALL_YAML);
    const arranged = autoArrangePlan(project!, "Offense");
    for (const broken of [
      "Offense:\n  states:\n    GetBall: [1, 2]\n    GetBall: [3, 4]\n",
      "Offense:\n\tstates: {}\n",
      "- not a mapping\n",
    ]) {
      expect(serializeLayoutYaml(arranged.layout, broken)).toBe(broken);
    }
  });

  it("rewrites only the positions that moved", () => {
    const layoutText = `Offense:
  states:
    GetBall: [100.5, 100] # hand placed
    GetOpen: [200, 300] # moves
`;
    const project = parseAlicaYaml(FOOTBALL_YAML, layoutText).project!;
    expect(serializeLayoutYaml(project.layout, layoutText)).toBe(layoutText);
    const same = { x: 200, y: 300 };
    expect(moveStateNode(project, "Offense", "GetOpen", same)).toBe(project);
    const moved = moveStateNode(project, "Offense", "GetOpen", {
      x: 240,
      y: 300,
    });
    expect(serializeLayoutYaml(moved.layout, layoutText)).toBe(
      layoutText.replace("[200, 300]", "[240, 300]")
    );
  });

  it("quotes new names that alicaplan would read as booleans or numbers", () => {
    let project = parseAlicaYaml(FOOTBALL_YAML).project!;
    project = addState(project, "Offense", "Off");
    project = renameState(project, "Offense", "GetOpen", "On");
    project = addBlackboardKey(project, "Offense", {
      name: "yes",
      type: "double",
    });
    project = addState(project, "Offense", "1_0");
    const out = serializeProjectToYaml(project);
    expect(out).toContain('"Off": []');
    expect(out).toContain('"On":');
    expect(out).toContain('state: "On"');
    expect(out).toContain('"yes": double');
    expect(out).toContain('"1_0": []');
    // Ordinary names stay plain, and the source's own scalars are not touched.
    expect(out).toContain("PassToMate:");
    expect(out).toContain("On -> Receiving");
  });

  it("writes constants in the {value: ...} form that alicaplan needs", () => {
    const { project } = parseAlicaYaml(FOOTBALL_YAML);
    for (const value of [0.5, true, "fast"]) {
      const next = setChildInMapping(
        project!,
        "Offense",
        "PassToMate",
        0,
        "power",
        { kind: "value", value }
      );
      expect(serializeProjectToYaml(next)).toMatch(
        new RegExp(`power:\\s*\\{?\\s*value: ${value}`)
      );
    }
  });

  it("keeps the comment on an edited priority and edits a role without a body", () => {
    const { project } = parseAlicaYaml(`
task_repository:
  tasks: [Play]
roleset:
  roles:
    Striker:
      priorities:
        Play: 0.9 # tuned in sim
    Sub:
`);
    let next = updateRolePriority(project!, "Striker", "Play", 0.8);
    next = updateRolePriority(next, "Sub", "Play", 0.3);
    expect(serializeProjectToYaml(next)).toContain("Play: 0.8 # tuned in sim");
    expect(next.roles["Sub"]!.priorities).toEqual({ Play: 0.3 });
  });

  const GUARDED_YAML = `
library: demo
task_repository:
  tasks: [Defend, Rest]
condition_repository:
  conditions:
    Done: { expr: "child_success('Block')" }
    IsChildSuccess:
      library: alica_standard_library
      blackboard: { childName: std::string }
behaviours:
  Block: {}
plans:
  Shoot:
    entryPoints:
      - { task: Defend, state: S }
    states:
      S: [Block]
      success: null
    transitions:
      - S -> success: Done
  Root:
    entryPoints:
      - { task: Defend, state: Mark }
      - { task: Defend, state: Idle }
    states:
      Mark: [Shoot]
      Idle: []
      Won:
        terminal: success
        post:
          quantifiers:
            - { scope: "state:Mark", sorts: [X] }
            - { scope: "ep:Defend #2", sorts: [X] }
    transitions:
      - Mark -> Won: { expr: 'child_success("Shoot") || child_failure("Shooter")' }
      - Idle -> Won:
          condition: IsChildSuccess
          in: { childName: { value: Shoot } }
  Match:
    master: true
    entryPoints:
      - { task: Defend, state: Go }
    states:
      Go: [Root]
roleset:
  roles:
    R: { priorities: { Defend: 1.0 } }
`;

  it("follows renames into quantifier scopes", () => {
    let project = parseAlicaYaml(GUARDED_YAML).project!;
    project = renameState(project, "Root", "Mark", "Marking");
    project = renameElementProjectWide(project, "task", "Defend", "Guard");
    const out = serializeProjectToYaml(project);
    expect(out).toMatch(/scope: "?state:Marking\b/);
    expect(out).toMatch(/scope: "?ep:Guard #2\b/);
    expect(
      serializeProjectToYaml(deleteEntryPoint(project, "Root", 0))
    ).toMatch(/scope: "?ep:Guard"?,/);
  });

  it("follows plan and behaviour renames into child outcome guards", () => {
    let project = parseAlicaYaml(GUARDED_YAML).project!;
    project = renameElementProjectWide(project, "plan", "Shoot", "Strike");
    project = renameElementProjectWide(project, "behaviour", "Block", "Stop");
    const out = serializeProjectToYaml(project);
    expect(out).toContain(
      'child_success("Strike") || child_failure("Shooter")'
    );
    expect(out).toContain("child_success('Stop')");
    expect(out).toContain("childName: {value: Strike}");
  });

  it("rejects extracting terminal states and quantified states", () => {
    const football = parseAlicaYaml(FOOTBALL_YAML).project!;
    expect(
      extractStatesToSubplan(
        football,
        "Shoot",
        Object.keys(football.plans["Shoot"]!.states),
        "Sub",
        "Attack"
      )
    ).toBe(football);
    const guarded = parseAlicaYaml(
      GUARDED_YAML.replace(
        /- Mark -> Won: .*/,
        '- Mark -> Won: { expr: "true" }'
      )
    ).project!;
    expect(
      extractStatesToSubplan(guarded, "Root", ["Mark"], "Sub", "Defend")
    ).toBe(guarded);
  });

  it("checks inline expression and inherited blackboards as alicaplan does", () => {
    const module = (transition: string, inherit = false) =>
      parseAlicaYaml(`
task_repository:
  tasks: [Play]
behaviours:
  Move:
    library: demo
    blackboard: { v: double }
plans:
  Root:
    master: true
    inheritBlackboard: ${inherit}
    blackboard: { gx: double }
    entryPoints:
      - { task: Play, state: A }
    states:
      A:
        - Move:
            in: { v: ${inherit ? "elsewhere" : "gx"} }
      B: []
    transitions:
      - A -> B: ${transition}
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`).project!;
    const inferred = module('{ expr: "abs(x) > 1.0", in: { x: gx } }');
    expect(codes(inferred)).toEqual([]);
    const flow = (project: typeof inferred) => [
      ...buildPlanDataFlow(project, "Root").wires.map((w) => w.mismatch),
      ...traceKeyAcrossHierarchy(project, "Root", "gx").map(
        (h) => h.typeMismatch
      ),
    ];
    expect(flow(inferred)).toEqual([false, false, false, false]);

    const missing = module('{ expr: "abs(x) > 1.0", in: { x: nope } }');
    expect(codes(missing)).toEqual(["unknown-parent-key"]);

    const inherited = module('{ expr: "true" }', true);
    expect(codes(inherited)).toEqual([]);
    expect(flow(inherited)).toEqual([false]);
  });

  it("reports the compile errors that graph edits can create", () => {
    const football = parseAlicaYaml(FOOTBALL_YAML).project!;
    expect(codes(football)).toEqual([]);
    const ep = { task: "Keep", min: 0, max: 1 };
    expect(
      codes(
        addTransition(football, "Keeper", {
          from: "Cleared",
          to: "Guard",
          expr: "true",
          in: {},
          out: {},
        })
      )
    ).toEqual(["terminal-has-transitions"]);
    expect(codes(deleteEntryPoint(football, "Keeper", 0))).toEqual([
      "entry-point",
    ]);
    for (const state of ["Guard", "Cleared"]) {
      expect(
        codes(addEntryPoint(football, "Keeper", { ...ep, state }))
      ).toEqual(["entry-point"]);
    }
  });

  it("qualifies a child reference only when its name is ambiguous", () => {
    const { project } = parseAlicaYaml(
      "behaviours: { Shoot: {}, Block: {} }\nplans: { Shoot: { states: {} } }\n"
    );
    expect(childRefFor(project!, "behaviour", "Shoot")).toBe("Shoot.beh");
    expect(childRefFor(project!, "plan", "Shoot")).toBe("Shoot.pml");
    expect(childRefFor(project!, "behaviour", "Block")).toBe("Block");
  });
});
