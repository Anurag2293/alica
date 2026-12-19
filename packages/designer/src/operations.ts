import {
  type AlicaProject,
  type BlackboardKeyDef,
  type EntryPointDef,
  type KeyMappingValue,
  type PlanDef,
  type PlanLayout,
  type Point2D,
  type TerminalKind,
  type TransitionDef,
  transitionLabel,
} from "./model.js";

function cloneProject(project: AlicaProject): AlicaProject {
  return structuredClone(project);
}

export function snapPoint(point: Point2D, grid = 20): Point2D {
  return {
    x: Math.round(point.x / grid) * grid,
    y: Math.round(point.y / grid) * grid,
  };
}

/**
 * Deterministic layered topological auto-arrange for a plan canvas.
 * Entry points sit on the left column; states are layered by BFS distance
 * from entry points (terminal states pushed to the rightmost column), with
 * vertical spacing accounting for each state's hanging child column height.
 */
export function computeAutoLayout(plan: PlanDef): PlanLayout {
  const entryPoints: Record<string, Point2D> = {};
  const states: Record<string, Point2D> = {};

  const stateNames = Object.keys(plan.states);
  const depth = new Map<string, number>();
  const queue: string[] = [];

  plan.entryPoints.forEach((ep, idx) => {
    entryPoints[ep.task || `ep_${idx}`] = { x: 80, y: 100 + idx * 140 };
    if (plan.states[ep.state] && !depth.has(ep.state)) {
      depth.set(ep.state, 0);
      queue.push(ep.state);
    }
  });

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curDepth = depth.get(cur) ?? 0;
    for (const tr of plan.transitions) {
      if (tr.from === cur && plan.states[tr.to] && !depth.has(tr.to)) {
        depth.set(tr.to, curDepth + 1);
        queue.push(tr.to);
      }
    }
  }

  let maxLayer = 0;
  for (const name of stateNames) {
    if (!depth.has(name)) {
      depth.set(name, 1);
    }
    const d = depth.get(name)!;
    if (d > maxLayer) maxLayer = d;
  }

  // Push terminal states to the rightmost layer so flows read left-to-right.
  for (const st of Object.values(plan.states)) {
    if (st.terminal) {
      depth.set(
        st.name,
        Math.max(depth.get(st.name) ?? 0, maxLayer + (maxLayer === 0 ? 1 : 0))
      );
    }
  }

  const columns = new Map<number, string[]>();
  for (const name of stateNames) {
    const col = depth.get(name) ?? 0;
    const list = columns.get(col) ?? [];
    list.push(name);
    columns.set(col, list);
  }

  const sortedCols = Array.from(columns.keys()).sort((a, b) => a - b);
  for (const colIdx of sortedCols) {
    const colStates = columns.get(colIdx) ?? [];
    let cursorY = 100;
    for (const stName of colStates) {
      const st = plan.states[stName]!;
      states[stName] = { x: 280 + colIdx * 250, y: cursorY };
      // Account for the hanging child spine height beneath each state circle.
      const footprint = 110 + st.children.length * 34;
      cursorY += Math.max(130, footprint);
    }
  }

  return { entryPoints, states };
}

export function autoArrangePlan(
  project: AlicaProject,
  planName: string
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan) return project;
  const next = cloneProject(project);
  next.layout[planName] = computeAutoLayout(plan);
  return next;
}

export function moveStateNode(
  project: AlicaProject,
  planName: string,
  stateName: string,
  pos: Point2D
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan || !plan.states[stateName]) return project;
  const next = cloneProject(project);
  if (!next.layout[planName]) {
    next.layout[planName] = computeAutoLayout(plan);
  }
  next.layout[planName]!.states[stateName] = { x: pos.x, y: pos.y };
  return next;
}

export function moveEntryPointNode(
  project: AlicaProject,
  planName: string,
  taskKey: string,
  pos: Point2D
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan) return project;
  const next = cloneProject(project);
  if (!next.layout[planName]) {
    next.layout[planName] = computeAutoLayout(plan);
  }
  next.layout[planName]!.entryPoints[taskKey] = { x: pos.x, y: pos.y };
  return next;
}

export function addState(
  project: AlicaProject,
  planName: string,
  stateName: string,
  terminal?: TerminalKind
): AlicaProject {
  const trimmed = stateName.trim();
  const plan = project.plans[planName];
  if (!plan || !trimmed || plan.states[trimmed]) return project;
  if (plan.master && terminal) return project;

  const next = cloneProject(project);
  const target = next.plans[planName]!;
  target.states[trimmed] = {
    name: trimmed,
    children: [],
    ...(terminal ? { terminal } : {}),
  };
  const layout = next.layout[planName] ?? computeAutoLayout(plan);
  const existingCount = Object.keys(layout.states).length;
  layout.states[trimmed] = {
    x: 280 + (existingCount % 4) * 240,
    y: 120 + Math.floor(existingCount / 4) * 160,
  };
  next.layout[planName] = layout;
  return next;
}

export function renameState(
  project: AlicaProject,
  planName: string,
  oldName: string,
  newName: string
): AlicaProject {
  const trimmed = newName.trim();
  const plan = project.plans[planName];
  if (
    !plan ||
    !trimmed ||
    oldName === trimmed ||
    !plan.states[oldName] ||
    plan.states[trimmed]
  ) {
    return project;
  }

  const next = cloneProject(project);
  const target = next.plans[planName]!;
  const rebuiltStates: typeof target.states = {};
  for (const [key, st] of Object.entries(target.states)) {
    if (key === oldName) {
      rebuiltStates[trimmed] = { ...st, name: trimmed };
    } else {
      rebuiltStates[key] = st;
    }
  }
  target.states = rebuiltStates;

  for (const ep of target.entryPoints) {
    if (ep.state === oldName) ep.state = trimmed;
  }

  const labelRenames = new Map<string, string>();
  for (const tr of target.transitions) {
    const oldLabel = transitionLabel(tr);
    if (tr.from === oldName) tr.from = trimmed;
    if (tr.to === oldName) tr.to = trimmed;
    const newLabel = transitionLabel(tr);
    if (oldLabel !== newLabel) {
      labelRenames.set(oldLabel, newLabel);
    }
  }
  for (const sync of Object.values(target.synchronisations)) {
    sync.transitions = sync.transitions.map((t) => labelRenames.get(t) ?? t);
  }

  const planLayout = next.layout[planName];
  if (planLayout && planLayout.states[oldName]) {
    planLayout.states[trimmed] = planLayout.states[oldName]!;
    delete planLayout.states[oldName];
  }
  return next;
}

export function deleteState(
  project: AlicaProject,
  planName: string,
  stateName: string
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan || !plan.states[stateName]) return project;
  const next = cloneProject(project);
  const target = next.plans[planName]!;
  delete target.states[stateName];
  target.entryPoints = target.entryPoints.filter(
    (ep) => ep.state !== stateName
  );
  const removedLabels = new Set<string>();
  target.transitions = target.transitions.filter((tr) => {
    const keep = tr.from !== stateName && tr.to !== stateName;
    if (!keep) removedLabels.add(transitionLabel(tr));
    return keep;
  });
  for (const sync of Object.values(target.synchronisations)) {
    sync.transitions = sync.transitions.filter((t) => !removedLabels.has(t));
  }
  if (next.layout[planName]) {
    delete next.layout[planName]!.states[stateName];
  }
  return next;
}

export function addTransition(
  project: AlicaProject,
  planName: string,
  tr: Omit<TransitionDef, "id">
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan || !plan.states[tr.from] || !plan.states[tr.to]) return project;
  const next = cloneProject(project);
  const target = next.plans[planName]!;
  const id = `tr_${Date.now()}_${target.transitions.length}`;
  target.transitions.push({ ...tr, id });
  return next;
}

export function updateTransition(
  project: AlicaProject,
  planName: string,
  transitionId: string,
  patch: Partial<Omit<TransitionDef, "id">>
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan) return project;
  const next = cloneProject(project);
  const target = next.plans[planName]!;
  const idx = target.transitions.findIndex((t) => t.id === transitionId);
  if (idx === -1) return project;
  const oldLabel = transitionLabel(target.transitions[idx]!);
  target.transitions[idx] = { ...target.transitions[idx]!, ...patch };
  const newLabel = transitionLabel(target.transitions[idx]!);
  if (oldLabel !== newLabel) {
    for (const sync of Object.values(target.synchronisations)) {
      sync.transitions = sync.transitions.map((t) =>
        t === oldLabel ? newLabel : t
      );
    }
  }
  return next;
}

export function deleteTransition(
  project: AlicaProject,
  planName: string,
  transitionId: string
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan) return project;
  const next = cloneProject(project);
  const target = next.plans[planName]!;
  const existing = target.transitions.find((t) => t.id === transitionId);
  if (!existing) return project;
  const label = transitionLabel(existing);
  target.transitions = target.transitions.filter((t) => t.id !== transitionId);
  for (const sync of Object.values(target.synchronisations)) {
    sync.transitions = sync.transitions.filter((t) => t !== label);
  }
  return next;
}

export function addEntryPoint(
  project: AlicaProject,
  planName: string,
  ep: EntryPointDef
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan || !ep.task.trim() || !plan.states[ep.state]) return project;
  const next = cloneProject(project);
  const taskName = ep.task.trim();
  if (!next.tasks.includes(taskName)) {
    next.tasks.push(taskName);
  }
  next.plans[planName]!.entryPoints.push({ ...ep, task: taskName });
  return next;
}

export function deleteEntryPoint(
  project: AlicaProject,
  planName: string,
  index: number
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan || index < 0 || index >= plan.entryPoints.length) return project;
  const next = cloneProject(project);
  next.plans[planName]!.entryPoints.splice(index, 1);
  return next;
}

export function addChildToState(
  project: AlicaProject,
  planName: string,
  stateName: string,
  ref: string
): AlicaProject {
  const plan = project.plans[planName];
  const st = plan?.states[stateName];
  if (!plan || !st || st.terminal) return project;
  const next = cloneProject(project);
  next.plans[planName]!.states[stateName]!.children.push({
    ref,
    in: {},
    out: {},
  });
  return next;
}

export function removeChildFromState(
  project: AlicaProject,
  planName: string,
  stateName: string,
  childIndex: number
): AlicaProject {
  const st = project.plans[planName]?.states[stateName];
  if (!st || childIndex < 0 || childIndex >= st.children.length) return project;
  const next = cloneProject(project);
  next.plans[planName]!.states[stateName]!.children.splice(childIndex, 1);
  return next;
}

export function setChildInMapping(
  project: AlicaProject,
  planName: string,
  stateName: string,
  childIndex: number,
  childKey: string,
  mapping: KeyMappingValue | null
): AlicaProject {
  const st = project.plans[planName]?.states[stateName];
  if (!st || !st.children[childIndex]) return project;
  const next = cloneProject(project);
  const child = next.plans[planName]!.states[stateName]!.children[childIndex]!;
  if (mapping === null) {
    delete child.in[childKey];
  } else {
    child.in[childKey] = mapping;
  }
  return next;
}

export function setChildOutMapping(
  project: AlicaProject,
  planName: string,
  stateName: string,
  childIndex: number,
  parentKey: string,
  childKey: string | null
): AlicaProject {
  const st = project.plans[planName]?.states[stateName];
  if (!st || !st.children[childIndex]) return project;
  const next = cloneProject(project);
  const child = next.plans[planName]!.states[stateName]!.children[childIndex]!;
  if (childKey === null) {
    delete child.out[parentKey];
  } else {
    child.out[parentKey] = childKey;
  }
  return next;
}

export function addBlackboardKey(
  project: AlicaProject,
  planName: string,
  keyDef: BlackboardKeyDef
): AlicaProject {
  const trimmed = keyDef.name.trim();
  const plan = project.plans[planName];
  if (!plan || !trimmed || plan.blackboard[trimmed]) return project;
  const next = cloneProject(project);
  next.plans[planName]!.blackboard[trimmed] = { ...keyDef, name: trimmed };
  return next;
}

export function deleteBlackboardKey(
  project: AlicaProject,
  planName: string,
  keyName: string
): AlicaProject {
  const plan = project.plans[planName];
  if (!plan || !plan.blackboard[keyName]) return project;
  const next = cloneProject(project);
  delete next.plans[planName]!.blackboard[keyName];
  return next;
}

export function updateRolePriority(
  project: AlicaProject,
  roleName: string,
  taskName: string,
  priority: number
): AlicaProject {
  if (!project.roles[roleName] || !Number.isFinite(priority)) return project;
  const next = cloneProject(project);
  next.roles[roleName]!.priorities[taskName] = Math.max(
    0,
    Math.min(1, priority)
  );
  return next;
}

export function renameElementProjectWide(
  project: AlicaProject,
  kind: "plan" | "behaviour" | "task" | "condition" | "role",
  oldName: string,
  newName: string
): AlicaProject {
  const trimmed = newName.trim();
  if (!trimmed || oldName === trimmed) return project;
  const next = cloneProject(project);

  if (kind === "plan") {
    if (!next.plans[oldName] || next.plans[trimmed]) return project;
    const p = next.plans[oldName]!;
    delete next.plans[oldName];
    next.plans[trimmed] = { ...p, name: trimmed };
    if (next.layout[oldName]) {
      next.layout[trimmed] = next.layout[oldName]!;
      delete next.layout[oldName];
    }
    for (const plan of Object.values(next.plans)) {
      for (const st of Object.values(plan.states)) {
        for (const child of st.children) {
          if (child.ref === oldName) child.ref = trimmed;
        }
      }
    }
    for (const pt of Object.values(next.plantypes)) {
      pt.plans = pt.plans.map((pn) => (pn === oldName ? trimmed : pn));
    }
  } else if (kind === "behaviour") {
    if (!next.behaviours[oldName] || next.behaviours[trimmed]) return project;
    const b = next.behaviours[oldName]!;
    delete next.behaviours[oldName];
    next.behaviours[trimmed] = { ...b, name: trimmed };
    for (const plan of Object.values(next.plans)) {
      for (const st of Object.values(plan.states)) {
        for (const child of st.children) {
          if (child.ref === oldName) child.ref = trimmed;
        }
      }
    }
  } else if (kind === "task") {
    if (!next.tasks.includes(oldName) || next.tasks.includes(trimmed))
      return project;
    next.tasks = next.tasks.map((t) => (t === oldName ? trimmed : t));
    for (const plan of Object.values(next.plans)) {
      for (const ep of plan.entryPoints) {
        if (ep.task === oldName) ep.task = trimmed;
      }
    }
    for (const role of Object.values(next.roles)) {
      if (oldName in role.priorities) {
        role.priorities[trimmed] = role.priorities[oldName]!;
        delete role.priorities[oldName];
      }
    }
  } else if (kind === "condition") {
    if (!next.conditions[oldName] || next.conditions[trimmed]) return project;
    const c = next.conditions[oldName]!;
    delete next.conditions[oldName];
    next.conditions[trimmed] = { ...c, name: trimmed };
    for (const plan of Object.values(next.plans)) {
      for (const tr of plan.transitions) {
        if (tr.condition === oldName) tr.condition = trimmed;
      }
    }
  } else if (kind === "role") {
    if (!next.roles[oldName] || next.roles[trimmed]) return project;
    const r = next.roles[oldName]!;
    delete next.roles[oldName];
    next.roles[trimmed] = { ...r, name: trimmed };
  }

  return next;
}

/**
 * Extract a subset of states from a plan into a brand-new child plan,
 * replacing them with a single state running the new child plan.
 */
export function extractStatesToSubplan(
  project: AlicaProject,
  parentPlanName: string,
  stateNames: string[],
  newSubplanName: string,
  entryTaskName: string
): AlicaProject {
  const subName = newSubplanName.trim();
  const taskName = entryTaskName.trim();
  const parent = project.plans[parentPlanName];
  if (
    !parent ||
    !subName ||
    !taskName ||
    project.plans[subName] ||
    stateNames.length === 0
  ) {
    return project;
  }
  const selected = new Set(stateNames.filter((s) => Boolean(parent.states[s])));
  if (selected.size === 0) return project;

  const next = cloneProject(project);
  const targetParent = next.plans[parentPlanName]!;
  if (!next.tasks.includes(taskName)) {
    next.tasks.push(taskName);
  }

  const subStates: PlanDef["states"] = {};
  for (const name of selected) {
    subStates[name] = targetParent.states[name]!;
    delete targetParent.states[name];
  }
  const firstSelected = Array.from(selected)[0]!;
  const internalTransitions: TransitionDef[] = [];
  const remainingTransitions: TransitionDef[] = [];
  const wrapperStateName = subName;

  for (const tr of targetParent.transitions) {
    const fromIn = selected.has(tr.from);
    const toIn = selected.has(tr.to);
    if (fromIn && toIn) {
      internalTransitions.push(tr);
    } else if (fromIn && !toIn) {
      remainingTransitions.push({ ...tr, from: wrapperStateName });
    } else if (!fromIn && toIn) {
      remainingTransitions.push({ ...tr, to: wrapperStateName });
    } else {
      remainingTransitions.push(tr);
    }
  }

  targetParent.states[wrapperStateName] = {
    name: wrapperStateName,
    children: [{ ref: subName, in: {}, out: {} }],
  };
  targetParent.transitions = remainingTransitions;
  for (const ep of targetParent.entryPoints) {
    if (selected.has(ep.state)) ep.state = wrapperStateName;
  }

  next.plans[subName] = {
    name: subName,
    master: false,
    blackboard: {},
    entryPoints: [{ task: taskName, state: firstSelected, min: 0, max: 1 }],
    states: subStates,
    transitions: internalTransitions,
    synchronisations: {},
  };
  next.layout[subName] = computeAutoLayout(next.plans[subName]!);
  next.layout[parentPlanName] = computeAutoLayout(targetParent);
  return next;
}
