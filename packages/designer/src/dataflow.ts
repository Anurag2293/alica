import {
  type AlicaProject,
  type BlackboardKeyDef,
  getElementBlackboard,
  resolveElementKind,
} from "./model.js";

export interface DataFlowWire {
  id: string;
  direction: "in" | "out";
  parentKey: string | null;
  literalValue?: string;
  targetColumnId: string;
  targetKey: string;
  parentType?: string;
  targetType?: string;
  mismatch: boolean;
  reason?: string;
}

export interface DataFlowColumn {
  id: string;
  kind:
    | "plan"
    | "behaviour"
    | "plantype"
    | "placeholder"
    | "condition"
    | "unknown";
  title: string;
  subtitle: string;
  keys: BlackboardKeyDef[];
}

export interface PlanDataFlow {
  planName: string;
  planKeys: BlackboardKeyDef[];
  columns: DataFlowColumn[];
  wires: DataFlowWire[];
}

export interface KeyTraceHop {
  direction: "origin" | "up" | "down";
  fromPlan: string;
  fromKey: string;
  toKind:
    | "plan"
    | "behaviour"
    | "condition"
    | "plantype"
    | "placeholder"
    | "unknown";
  toName: string;
  toKey: string;
  flow: "in" | "out";
  typeMismatch: boolean;
  depth: number;
}

export function buildPlanDataFlow(
  project: AlicaProject,
  planName: string
): PlanDataFlow {
  const plan = project.plans[planName];
  if (!plan) {
    return { planName, planKeys: [], columns: [], wires: [] };
  }

  const planKeys = Object.values(plan.blackboard);
  const columns: DataFlowColumn[] = [];
  const wires: DataFlowWire[] = [];
  let wireSeq = 0;

  for (const state of Object.values(plan.states)) {
    state.children.forEach((child, idx) => {
      const colId = `state:${state.name}:child:${idx}:${child.ref}`;
      const childBb = getElementBlackboard(project, child.ref);
      const kind = resolveElementKind(project, child.ref);
      columns.push({
        id: colId,
        kind,
        title: child.ref,
        subtitle: `State ${state.name}`,
        keys: Object.values(childBb),
      });

      for (const [childKey, mapping] of Object.entries(child.in)) {
        const targetDef = childBb[childKey];
        if (mapping.kind === "value") {
          wires.push({
            id: `w_${wireSeq++}`,
            direction: "in",
            parentKey: null,
            literalValue: String(mapping.value ?? ""),
            targetColumnId: colId,
            targetKey: childKey,
            targetType: targetDef?.type,
            mismatch: !targetDef,
            reason: !targetDef ? `Unknown key '${childKey}'` : undefined,
          });
        } else if (mapping.key) {
          const parentDef = plan.blackboard[mapping.key];
          const mismatch =
            !parentDef || !targetDef || parentDef.type !== targetDef.type;
          const reason = !parentDef
            ? `Missing plan key '${mapping.key}'`
            : !targetDef
            ? `Unknown child key '${childKey}'`
            : parentDef.type !== targetDef.type
            ? `${parentDef.type} ≠ ${targetDef.type}`
            : undefined;
          wires.push({
            id: `w_${wireSeq++}`,
            direction: "in",
            parentKey: mapping.key,
            targetColumnId: colId,
            targetKey: childKey,
            parentType: parentDef?.type,
            targetType: targetDef?.type,
            mismatch,
            reason,
          });
        }
      }

      for (const [parentKey, childKey] of Object.entries(child.out)) {
        const parentDef = plan.blackboard[parentKey];
        const targetDef = childBb[childKey];
        const mismatch =
          !parentDef || !targetDef || parentDef.type !== targetDef.type;
        const reason = !parentDef
          ? `Missing plan key '${parentKey}'`
          : !targetDef
          ? `Unknown child key '${childKey}'`
          : parentDef.type !== targetDef.type
          ? `${targetDef.type} ≠ ${parentDef.type}`
          : undefined;
        wires.push({
          id: `w_${wireSeq++}`,
          direction: "out",
          parentKey,
          targetColumnId: colId,
          targetKey: childKey,
          parentType: parentDef?.type,
          targetType: targetDef?.type,
          mismatch,
          reason,
        });
      }
    });
  }

  for (const tr of plan.transitions) {
    const condBb = tr.condition
      ? project.conditions[tr.condition]?.blackboard ?? {}
      : tr.blackboard ?? {};
    const hasMappings =
      Object.keys(tr.in).length > 0 || Object.keys(tr.out).length > 0;
    if (!hasMappings && Object.keys(condBb).length === 0) continue;

    const colId = `transition:${tr.id}`;
    columns.push({
      id: colId,
      kind: "condition",
      title: tr.condition ?? "inline expr",
      subtitle: `${tr.from} → ${tr.to}`,
      keys: Object.values(condBb),
    });

    for (const [condKey, mapping] of Object.entries(tr.in)) {
      const targetDef = condBb[condKey];
      if (mapping.kind === "value") {
        wires.push({
          id: `w_${wireSeq++}`,
          direction: "in",
          parentKey: null,
          literalValue: String(mapping.value ?? ""),
          targetColumnId: colId,
          targetKey: condKey,
          targetType: targetDef?.type,
          mismatch: !targetDef,
          reason: !targetDef ? `Unknown condition key '${condKey}'` : undefined,
        });
      } else if (mapping.key) {
        const parentDef = plan.blackboard[mapping.key];
        const mismatch =
          !parentDef || !targetDef || parentDef.type !== targetDef.type;
        const reason = !parentDef
          ? `Missing plan key '${mapping.key}'`
          : !targetDef
          ? `Unknown condition key '${condKey}'`
          : parentDef.type !== targetDef.type
          ? `${parentDef.type} ≠ ${targetDef.type}`
          : undefined;
        wires.push({
          id: `w_${wireSeq++}`,
          direction: "in",
          parentKey: mapping.key,
          targetColumnId: colId,
          targetKey: condKey,
          parentType: parentDef?.type,
          targetType: targetDef?.type,
          mismatch,
          reason,
        });
      }
    }
  }

  return { planName, planKeys, columns, wires };
}

/**
 * Trace a blackboard key both UP into parent plans and DOWN into child plans,
 * behaviours, and transition conditions across the entire hierarchy.
 */
export function traceKeyAcrossHierarchy(
  project: AlicaProject,
  startPlanName: string,
  startKeyName: string
): KeyTraceHop[] {
  const hops: KeyTraceHop[] = [];
  const visitedDown = new Set<string>([`${startPlanName}:${startKeyName}`]);
  const visitedUp = new Set<string>([`${startPlanName}:${startKeyName}`]);

  // Traverse DOWN
  const downQueue: Array<{ planName: string; keyName: string; depth: number }> =
    [{ planName: startPlanName, keyName: startKeyName, depth: 0 }];
  while (downQueue.length > 0) {
    const cur = downQueue.shift()!;
    const plan = project.plans[cur.planName];
    if (!plan) continue;
    const parentType = plan.blackboard[cur.keyName]?.type;

    for (const state of Object.values(plan.states)) {
      for (const child of state.children) {
        const kind = resolveElementKind(project, child.ref);
        const childBb = getElementBlackboard(project, child.ref);

        for (const [childKey, mapping] of Object.entries(child.in)) {
          if (mapping.kind === "key" && mapping.key === cur.keyName) {
            const targetType = childBb[childKey]?.type;
            hops.push({
              direction: "down",
              fromPlan: cur.planName,
              fromKey: cur.keyName,
              toKind: kind,
              toName: child.ref,
              toKey: childKey,
              flow: "in",
              typeMismatch:
                !parentType || !targetType || parentType !== targetType,
              depth: cur.depth + 1,
            });
            const nextToken = `${child.ref}:${childKey}`;
            if (kind === "plan" && !visitedDown.has(nextToken)) {
              visitedDown.add(nextToken);
              downQueue.push({
                planName: child.ref,
                keyName: childKey,
                depth: cur.depth + 1,
              });
            }
          }
        }

        for (const [parentKey, childKey] of Object.entries(child.out)) {
          if (parentKey === cur.keyName) {
            const targetType = childBb[childKey]?.type;
            hops.push({
              direction: "down",
              fromPlan: cur.planName,
              fromKey: cur.keyName,
              toKind: kind,
              toName: child.ref,
              toKey: childKey,
              flow: "out",
              typeMismatch:
                !parentType || !targetType || parentType !== targetType,
              depth: cur.depth + 1,
            });
            const nextToken = `${child.ref}:${childKey}`;
            if (kind === "plan" && !visitedDown.has(nextToken)) {
              visitedDown.add(nextToken);
              downQueue.push({
                planName: child.ref,
                keyName: childKey,
                depth: cur.depth + 1,
              });
            }
          }
        }
      }
    }

    for (const tr of plan.transitions) {
      const condBb = tr.condition
        ? project.conditions[tr.condition]?.blackboard ?? {}
        : tr.blackboard ?? {};
      for (const [condKey, mapping] of Object.entries(tr.in)) {
        if (mapping.kind === "key" && mapping.key === cur.keyName) {
          const targetType = condBb[condKey]?.type;
          hops.push({
            direction: "down",
            fromPlan: cur.planName,
            fromKey: cur.keyName,
            toKind: "condition",
            toName: tr.condition ?? `${tr.from} -> ${tr.to}`,
            toKey: condKey,
            flow: "in",
            typeMismatch:
              !parentType || !targetType || parentType !== targetType,
            depth: cur.depth + 1,
          });
        }
      }
    }
  }

  // Traverse UP into parent plans that map into this plan
  const upQueue: Array<{ planName: string; keyName: string; depth: number }> = [
    { planName: startPlanName, keyName: startKeyName, depth: 0 },
  ];
  while (upQueue.length > 0) {
    const cur = upQueue.shift()!;
    const childType =
      project.plans[cur.planName]?.blackboard[cur.keyName]?.type;
    for (const parentPlan of Object.values(project.plans)) {
      for (const state of Object.values(parentPlan.states)) {
        for (const child of state.children) {
          if (child.ref !== cur.planName) continue;
          for (const [childKey, mapping] of Object.entries(child.in)) {
            if (
              childKey === cur.keyName &&
              mapping.kind === "key" &&
              mapping.key
            ) {
              const parentType = parentPlan.blackboard[mapping.key]?.type;
              hops.push({
                direction: "up",
                fromPlan: cur.planName,
                fromKey: cur.keyName,
                toKind: "plan",
                toName: parentPlan.name,
                toKey: mapping.key,
                flow: "in",
                typeMismatch:
                  !parentType || !childType || parentType !== childType,
                depth: cur.depth + 1,
              });
              const nextToken = `${parentPlan.name}:${mapping.key}`;
              if (!visitedUp.has(nextToken)) {
                visitedUp.add(nextToken);
                upQueue.push({
                  planName: parentPlan.name,
                  keyName: mapping.key,
                  depth: cur.depth + 1,
                });
              }
            }
          }
          for (const [parentKey, childKey] of Object.entries(child.out)) {
            if (childKey === cur.keyName) {
              const parentType = parentPlan.blackboard[parentKey]?.type;
              hops.push({
                direction: "up",
                fromPlan: cur.planName,
                fromKey: cur.keyName,
                toKind: "plan",
                toName: parentPlan.name,
                toKey: parentKey,
                flow: "out",
                typeMismatch:
                  !parentType || !childType || parentType !== childType,
                depth: cur.depth + 1,
              });
              const nextToken = `${parentPlan.name}:${parentKey}`;
              if (!visitedUp.has(nextToken)) {
                visitedUp.add(nextToken);
                upQueue.push({
                  planName: parentPlan.name,
                  keyName: parentKey,
                  depth: cur.depth + 1,
                });
              }
            }
          }
        }
      }
    }
  }

  return hops;
}
