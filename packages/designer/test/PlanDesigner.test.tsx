import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

    // Renders master plan canvas and hierarchy tree
    expect(
      screen.getByRole("img", { name: "Plan canvas for Match" })
    ).toBeTruthy();

    // Navigate into child plan AttackPlan via hierarchy sidebar
    fireEvent.click(screen.getAllByRole("button", { name: "AttackPlan" })[0]!);
    expect(
      screen.getByRole("img", { name: "Plan canvas for AttackPlan" })
    ).toBeTruthy();

    // Add a new state in inspector -> emits YAML update and enables Undo
    const stateInput = screen.getByPlaceholderText("State name");
    fireEvent.change(stateInput, { target: { value: "Celebrate" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(onChange).toHaveBeenCalled();
    expect(onChange.mock.calls.at(-1)?.[0]).toContain("Celebrate");

    // Undo removes the added state; Redo puts it back
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onChange.mock.calls.at(-1)?.[0]).not.toContain("Celebrate");
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    expect(onChange.mock.calls.at(-1)?.[0]).toContain("Celebrate");

    // Switch to Data flow tab and trace shot_range
    fireEvent.click(screen.getByRole("tab", { name: "Data flow" }));
    fireEvent.click(screen.getByRole("button", { name: /shot_range/ }));
    expect(screen.getByText(/Key Trace:/)).toBeTruthy();
    expect(screen.getByText(/CloseEnough\.dist \(condition\)/)).toBeTruthy();

    // Clicking the unreachable-state warning switches back to Canvas and selects Celebrate
    fireEvent.click(screen.getByRole("button", { name: /unreachable-state/ }));
    expect(screen.getByText("State: Celebrate")).toBeTruthy();

    // Switch to Roles tab
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
    expect(screen.getByText("Striker")).toBeTruthy();

    // Switch to YAML tab
    fireEvent.click(screen.getByRole("tab", { name: "YAML" }));
    const textarea = screen.getByLabelText(
      "ALICA YAML source"
    ) as HTMLTextAreaElement;
    expect(textarea.value).toContain("Celebrate");
  });
});
