import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseAlicaYaml, parseLayoutYaml } from "../src/index";
import { PlanDesigner } from "../src/PlanDesigner";

afterEach(() => {
  cleanup();
});

const SAMPLE_YAML = `
task_repository:
  tasks: [Play, Attack]

condition_repository:
  conditions:
    CloseEnough:
      blackboard:
        dist: double
      expr: "global.ball_dist < dist"

behaviours:
  Dribble:
    library: football_behaviours
    frequency: 30
    implementation: Dribble
  Shoot:
    library: football_behaviours
    frequency: 30
    implementation: Shoot

plans:
  Match:
    master: true
    entryPoints:
      - { task: Play, state: Playing }
    states:
      Playing: [AttackPlan]

  AttackPlan:
    blackboard:
      shot_range: { type: double, default: "10.0" }
    entryPoints:
      - { task: Attack, state: BuildUp, min: 0, max: 1 }
    states:
      BuildUp: [Dribble]
      Shooting: [Shoot]
    transitions:
      - BuildUp -> Shooting:
          condition: CloseEnough
          in: { dist: shot_range }

roleset:
  roles:
    Striker:
      priorities: { Play: 0.9, Attack: 0.95 }
`;

describe("PlanDesigner component", () => {
  it("navigates hierarchy, traces keys in Data flow, edits states with Undo/Redo, and switches tabs", () => {
    const onChange = vi.fn();
    render(<PlanDesigner yaml={SAMPLE_YAML} onChangeYaml={onChange} />);

    expect(
      screen.getByRole("img", { name: "Plan canvas for Match" })
    ).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: "AttackPlan" })[0]!);
    expect(
      screen.getByRole("img", { name: "Plan canvas for AttackPlan" })
    ).toBeTruthy();

    const stateInput = screen.getByPlaceholderText("State name");
    fireEvent.change(stateInput, { target: { value: "Celebrate" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(onChange).toHaveBeenCalled();
    expect(onChange.mock.calls.at(-1)?.[0]).toContain("Celebrate");

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onChange.mock.calls.at(-1)?.[0]).not.toContain("Celebrate");
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    expect(onChange.mock.calls.at(-1)?.[0]).toContain("Celebrate");

    fireEvent.click(screen.getByRole("tab", { name: "Data flow" }));
    fireEvent.click(screen.getByRole("button", { name: /shot_range/ }));
    expect(screen.getByText(/Key Trace:/)).toBeTruthy();
    expect(screen.getByText(/CloseEnough\.dist \(condition\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /unreachable-state/ }));
    expect(screen.getByText("State: Celebrate")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
    expect(screen.getByText("Striker")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "YAML" }));
    const textarea = screen.getByLabelText(
      "ALICA YAML source"
    ) as HTMLTextAreaElement;
    expect(textarea.value).toContain("Celebrate");
  });

  it("keeps YAML and visual edits in one history and never clobbers invalid YAML", () => {
    const onChange = vi.fn();
    render(<PlanDesigner yaml={SAMPLE_YAML} onChangeYaml={onChange} />);

    // Add state -> Undo -> edit YAML -> Redo must be disabled!
    fireEvent.change(screen.getByPlaceholderText("State name"), {
      target: { value: "TempState" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(
      (screen.getByRole("button", { name: "Redo" }) as HTMLButtonElement)
        .disabled
    ).toBe(false);

    fireEvent.click(screen.getByRole("tab", { name: "YAML" }));
    const textarea = screen.getByLabelText(
      "ALICA YAML source"
    ) as HTMLTextAreaElement;
    const editedYaml = SAMPLE_YAML.replace("Playing:", "ActivePlay:").replace(
      "state: Playing",
      "state: ActivePlay"
    );
    fireEvent.change(textarea, { target: { value: editedYaml } });

    // Redo is cleared by YAML edit
    expect(
      (screen.getByRole("button", { name: "Redo" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);

    // Type invalid YAML -> switches to Canvas show parse banner and disable visual mutations
    fireEvent.change(textarea, { target: { value: "plans: [" } });
    expect(screen.getByText(/yaml-parse/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Canvas" }));
    expect(screen.getByRole("alert").textContent).toContain(
      "Visual editing paused"
    );
    expect(screen.queryByPlaceholderText("State name")).toBeNull();

    // Undo restores valid YAML AND clears parse error
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/yaml-parse/)).toBeNull();
    expect(onChange.mock.calls.at(-1)?.[0]).toContain("ActivePlay");
  });

  it("persists layout changes via onChangeLayoutYaml with Undo/Redo and hides Auto-arrange in readOnly", () => {
    const onChangeLayout = vi.fn();
    const { rerender } = render(
      <PlanDesigner yaml={SAMPLE_YAML} onChangeLayoutYaml={onChangeLayout} />
    );

    fireEvent.click(screen.getByRole("button", { name: "Auto-arrange" }));
    expect(onChangeLayout).toHaveBeenCalledTimes(1);
    expect(onChangeLayout.mock.calls[0]?.[0]).toContain("Match:");
    expect(onChangeLayout.mock.calls[0]?.[0]).toContain("Playing:");

    // Undo reverts layout
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onChangeLayout).toHaveBeenCalledTimes(2);
    expect(onChangeLayout.mock.calls[1]?.[0]).toBe("");

    // readOnly hides Auto-arrange and Undo/Redo
    rerender(
      <PlanDesigner
        yaml={SAMPLE_YAML}
        readOnly
        onChangeLayoutYaml={onChangeLayout}
      />
    );
    expect(screen.queryByRole("button", { name: "Auto-arrange" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("renders distinct duplicate entry points and marks only the synced parallel edge", () => {
    const yaml = `
task_repository:
  tasks: [Attack]
condition_repository:
  conditions:
    C1: { expr: "true" }
    C2: { expr: "false" }
plans:
  Root:
    master: true
    entryPoints:
      - { task: Attack, state: A }
      - { task: Attack, state: B }
    states:
      A: []
      B: []
    transitions:
      - A -> B: C1
      - A -> B: C2
    synchronisations:
      sync_two:
        transitions: ["A -> B #2"]
roleset:
  roles:
    R: { priorities: { Attack: 1.0 } }
`;
    const { container } = render(<PlanDesigner yaml={yaml} />);
    const epNodes = container.querySelectorAll("[data-ep-key]");
    expect(
      Array.from(epNodes).map((n) => n.getAttribute("data-ep-key"))
    ).toEqual(["Attack", "Attack #2"]);
    const syncTexts = Array.from(container.querySelectorAll("text")).filter(
      (t) => t.textContent === "sync_two"
    );
    expect(syncTexts).toHaveLength(1);
  });

  it("reloads both yaml and layoutYaml atomically without reverting to the previous module", () => {
    const oldYaml = `
task_repository:
  tasks: [Play]
plans:
  OldPlan:
    master: true
    entryPoints:
      - { task: Play, state: OldState }
    states:
      OldState: []
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
    const newYaml = `
task_repository:
  tasks: [Play]
plans:
  NewPlan:
    master: true
    entryPoints:
      - { task: Play, state: NewState }
    states:
      NewState: []
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
    const oldLayout = "OldPlan:\n  states:\n    OldState: [280, 100]\n";
    const newLayout = "NewPlan:\n  states:\n    NewState: [420, 220]\n";
    const onChange = vi.fn();

    const { rerender } = render(
      <PlanDesigner
        yaml={oldYaml}
        layoutYaml={oldLayout}
        onChangeYaml={onChange}
      />
    );
    expect(
      screen.getByRole("img", { name: "Plan canvas for OldPlan" })
    ).toBeTruthy();

    // Reload both yaml and layoutYaml in the same render
    rerender(
      <PlanDesigner
        yaml={newYaml}
        layoutYaml={newLayout}
        onChangeYaml={onChange}
      />
    );
    expect(
      screen.getByRole("img", { name: "Plan canvas for NewPlan" })
    ).toBeTruthy();

    // Subsequent visual edit must emit NewPlan, never reverting to OldPlan
    fireEvent.change(screen.getByPlaceholderText("State name"), {
      target: { value: "AddedState" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const emitted = onChange.mock.calls.at(-1)?.[0] as string;
    expect(emitted).toContain("NewPlan");
    expect(emitted).toContain("AddedState");
    expect(emitted).not.toContain("OldPlan");
  });

  it("displays and updates slash-qualified role priorities in place in the Roles tab", () => {
    const yaml = `
task_repository:
  name: TeamTasks
  tasks: [Attack]
plans:
  Match:
    master: true
    entryPoints:
      - { task: TeamTasks/Attack, state: Play }
    states:
      Play: []
roleset:
  roles:
    Striker:
      priorities:
        TeamTasks/Attack: 0.9
`;
    const onChange = vi.fn();
    render(<PlanDesigner yaml={yaml} onChangeYaml={onChange} />);
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
    const input = screen.getByLabelText(
      "Striker priority for Attack"
    ) as HTMLInputElement;
    expect(input.value).toBe("0.9");
    fireEvent.change(input, { target: { value: "0.6" } });
    const emitted = onChange.mock.calls.at(-1)?.[0] as string;
    expect(emitted).toContain("TeamTasks/Attack: 0.6");
    expect(emitted).not.toMatch(/^\s+Attack:/m);
  });

  const dragModule = (plan: string) => `
task_repository:
  tasks: [Play]
plans:
  ${plan}:
    master: true
    entryPoints:
      - { task: Play, state: Start }
    states:
      Start: []
roleset:
  roles:
    R: { priorities: { Play: 1.0 } }
`;
  // jsdom's PointerEvent drops clientX/clientY, so send mouse events by those names.
  const pointer = (
    target: Element,
    type: string,
    clientX: number,
    clientY: number
  ) =>
    fireEvent(
      target,
      new MouseEvent(type, { bubbles: true, clientX, clientY })
    );
  const dragLayout = (plan: string, x: number, y: number) =>
    `${plan}:\n  states:\n    Start: [${x}, ${y}]\n`;

  it.each([
    {
      name: "yaml and layoutYaml",
      yaml: dragModule("New"),
      layout: dragLayout("New", 400, 200),
      plan: "New",
      start: { x: 400, y: 200 },
    },
    {
      name: "layoutYaml only",
      yaml: dragModule("Old"),
      layout: dragLayout("Old", 400, 200),
      plan: "Old",
      start: { x: 400, y: 200 },
    },
    {
      name: "yaml only",
      yaml: dragModule("Old").replace("Play: 1.0", "Play: 0.5"),
      layout: dragLayout("Old", 280, 100),
      plan: "Old",
      start: { x: 280, y: 100 },
    },
  ])(
    "cancels an active canvas drag when the host reloads $name",
    ({ yaml, layout, plan, start }) => {
      const onChangeYaml = vi.fn();
      const onChangeLayoutYaml = vi.fn();
      const callbacks = { onChangeYaml, onChangeLayoutYaml };
      const { rerender } = render(
        <PlanDesigner
          yaml={dragModule("Old")}
          layoutYaml={dragLayout("Old", 280, 100)}
          {...callbacks}
        />
      );
      const canvas = (name: string) =>
        screen.getByRole("img", { name: `Plan canvas for ${name}` });
      // React's pointer handlers bubble, so the state's label starts its drag.
      const node = within(canvas("Old")).getAllByText("Start")[0]!;

      pointer(node, "pointerdown", 280, 100);
      rerender(<PlanDesigner yaml={yaml} layoutYaml={layout} {...callbacks} />);
      pointer(canvas(plan), "pointermove", 600, 320);
      pointer(canvas(plan), "pointerup", 600, 320);

      expect(onChangeYaml).not.toHaveBeenCalled();
      expect(onChangeLayoutYaml).not.toHaveBeenCalled();
      expect(
        (screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement)
          .disabled
      ).toBe(true);

      // The next save keeps the position that the host supplied.
      fireEvent.change(screen.getByPlaceholderText("State name"), {
        target: { value: "Added" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      const saved = parseLayoutYaml(
        onChangeLayoutYaml.mock.calls.at(-1)?.[0] as string
      ).layout!;
      expect(saved[plan]!.states["Start"]).toEqual(start);
    }
  );

  it.each([
    {
      order: "bare key last",
      priorities: "{ TeamTasks/Attack: 0.9, Attack: 0.5 }",
      shown: "0.5",
      kept: "Attack",
    },
    {
      order: "qualified key last",
      priorities: "{ Attack: 0.5, TeamTasks/Attack: 0.9 }",
      shown: "0.9",
      kept: "TeamTasks/Attack",
    },
  ])(
    "shows and edits the duplicate role priority that alicaplan compiles ($order)",
    ({ priorities, shown, kept }) => {
      const yaml = `
task_repository:
  name: TeamTasks
  tasks: [Attack]
plans:
  Match:
    master: true
    entryPoints:
      - { task: Attack, state: Play }
    states:
      Play: []
roleset:
  roles:
    Striker:
      priorities: ${priorities}
`;
      const onChange = vi.fn();
      render(<PlanDesigner yaml={yaml} onChangeYaml={onChange} />);
      fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
      const cell = () =>
        screen.getByLabelText(
          "Striker priority for Attack"
        ) as HTMLInputElement;
      expect(cell().value).toBe(shown);

      fireEvent.change(cell(), { target: { value: "0.6" } });
      expect(cell().value).toBe("0.6");
      const emitted = onChange.mock.calls.at(-1)?.[0] as string;
      expect(
        parseAlicaYaml(emitted).project!.roles["Striker"]!.priorities
      ).toEqual({ [kept]: 0.6 });
    }
  );

  it("shows the roleset default for tasks that a role does not list", () => {
    const withoutAttack = SAMPLE_YAML.replace(", Attack: 0.95", "");
    const { rerender } = render(<PlanDesigner yaml={withoutAttack} />);
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
    const cell = () =>
      screen.getByLabelText("Striker priority for Attack") as HTMLInputElement;
    expect(cell().value).toBe("0.5");
    rerender(
      <PlanDesigner
        yaml={withoutAttack.replace(
          "roleset:",
          "roleset:\n  defaultPriority: 0.2"
        )}
      />
    );
    expect(cell().value).toBe("0.2");
  });

  it("offers only blackboard types that alicaplan accepts", () => {
    render(<PlanDesigner yaml={SAMPLE_YAML} />);
    const picker = screen.getByRole("option", { name: "int64" }).parentElement!;
    const offered = within(picker)
      .getAllByRole("option")
      .map((o) => (o as HTMLOptionElement).value);
    expect(offered).toEqual(["double", "int64", "bool", "std::string"]);
  });

  it("reports an unreadable layout file and never overwrites it", () => {
    const onChangeYaml = vi.fn();
    const onChangeLayoutYaml = vi.fn();
    render(
      <PlanDesigner
        yaml={SAMPLE_YAML}
        layoutYaml={
          "Match:\n  states:\n    Playing: [1, 2]\n    Playing: [3, 4]\n"
        }
        onChangeYaml={onChangeYaml}
        onChangeLayoutYaml={onChangeLayoutYaml}
      />
    );
    expect(screen.getByText("layout-parse")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("State name"), {
      target: { value: "Added" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(onChangeYaml).toHaveBeenCalledTimes(1);
    expect(onChangeLayoutYaml).not.toHaveBeenCalled();
  });

  it("drops the history when the host reloads a module that does not parse", () => {
    const { rerender } = render(<PlanDesigner yaml={SAMPLE_YAML} />);
    fireEvent.change(screen.getByPlaceholderText("State name"), {
      target: { value: "Added" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const undo = () =>
      screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;
    expect(undo().disabled).toBe(false);
    rerender(<PlanDesigner yaml={"plans: ["} />);
    expect(undo().disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).not.toContain("Undo");
  });

  it("does not save anything when a state is clicked without moving it", () => {
    const onChangeLayoutYaml = vi.fn();
    render(
      <PlanDesigner
        yaml={SAMPLE_YAML}
        layoutYaml={"Match: { states: { Playing: [300.5, 100] } }\n"}
        onChangeLayoutYaml={onChangeLayoutYaml}
      />
    );
    const canvas = screen.getByRole("img", { name: "Plan canvas for Match" });
    pointer(within(canvas).getByText("Playing"), "pointerdown", 300, 100);
    pointer(canvas, "pointerup", 300, 100);
    expect(onChangeLayoutYaml).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
  });

  it("uses no class names or ids that ad blockers hide", () => {
    const { container } = render(<PlanDesigner yaml={SAMPLE_YAML} />);
    const names = () =>
      Array.from(container.querySelectorAll("*")).flatMap((el) => [
        ...Array.from(el.classList),
        ...(el.id ? [el.id] : []),
      ]);
    for (const tab of screen.getAllByRole("tab")) {
      fireEvent.click(tab);
      expect(names()).toContain("pd-root");
      expect(names().filter((n) => /^ads?-/.test(n))).toEqual([]);
    }
  });
});
