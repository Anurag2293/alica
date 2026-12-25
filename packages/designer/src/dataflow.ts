import {
  type AlicaProject,
  type BlackboardKeyDef,
  type KeyBoard,
  getElementBlackboard,
  getElementBlackboards,
  getTransitionBoard,
  keyTypeOn,
  keyTypesFit,
  ownGet,
  resolveCondition,
  resolveElementTarget,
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
  const plan = ownGet(project.plans, planName);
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
      const childBoards = getElementBlackboards(project, child.ref);
      const target = resolveElementTarget(project, child.ref);
      columns.push({
        id: colId,
        kind: target.kind,
        title: child.ref,
        subtitle: `State ${state.name}`,
        keys: Object.values(childBb),
      });

      const checkTargetBoards = (
        childKey: string,
        expectedType: string | null | undefined,
        direction: "in" | "out"
      ): { targetType?: string; reason?: string; mismatch: boolean } => {
        if (childBoards.length === 0) {
          return {
            mismatch: true,
            reason: `Unknown child key '${childKey}'`,
          };
        }
        let seenType: string | undefined;
        for (const board of childBoards) {
          const type = keyTypeOn(board, childKey);
          if (type === undefined) {
            return {
              targetType: seenType,
              mismatch: true,
              reason: `Unknown key '${board.name}.${childKey}'`,
            };
          }
          seenType ??= type ?? undefined;
          if (expectedType === undefined) continue;
          const [from, to] =
            direction === "in" ? [expectedType, type] : [type, expectedType];
          if (!keyTypesFit(from, to)) {
            return {
              targetType: type ?? undefined,
              mismatch: true,
              reason: `${from} ≠ ${to}`,
            };
          }
        }
        return { targetType: seenType, mismatch: false };
      };

      for (const [childKey, mapping] of Object.entries(child.in)) {
        if (mapping.kind === "value") {
          const checked = checkTargetBoards(childKey, undefined, "in");
          wires.push({
            id: `w_${wireSeq++}`,
            direction: "in",
            parentKey: null,
            literalValue: String(mapping.value ?? ""),
            targetColumnId: colId,
            targetKey: childKey,
            targetType: checked.targetType,
            mismatch: checked.mismatch,
            reason: checked.reason,
          });
        } else if (mapping.key) {
          const parentDef = ownGet(plan.blackboard, mapping.key);
          const parentType = keyTypeOn(plan, mapping.key);
          const checked = checkTargetBoards(childKey, parentType, "in");
          const mismatch = parentType === undefined || checked.mismatch;
          const reason =
            parentType === undefined
              ? `Missing plan key '${mapping.key}'`
              : checked.reason;
          wires.push({
            id: `w_${wireSeq++}`,
            direction: "in",
            parentKey: mapping.key,
            targetColumnId: colId,
            targetKey: childKey,
            parentType: parentDef?.type,
            targetType: checked.targetType,
            mismatch,
            reason,
          });
        }
      }

      for (const [parentKey, childKey] of Object.entries(child.out)) {
        const parentDef = ownGet(plan.blackboard, parentKey);
        const parentType = keyTypeOn(plan, parentKey);
        const checked = checkTargetBoards(childKey, parentType, "out");
        const mismatch = parentType === undefined || checked.mismatch;
        const reason =
          parentType === undefined
            ? `Missing plan key '${parentKey}'`
            : checked.reason;
        wires.push({
          id: `w_${wireSeq++}`,
          direction: "out",
          parentKey,
          targetColumnId: colId,
          targetKey: childKey,
          parentType: parentDef?.type,
          targetType: checked.targetType,
          mismatch,
          reason,
        });
      }
    });
  }

  for (const tr of plan.transitions) {
    const condBoard = getTransitionBoard(project, plan, tr);
    const condBb = condBoard.blackboard;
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
      const targetDef = ownGet(condBb, condKey);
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
        const parentDef = ownGet(plan.blackboard, mapping.key);
        const parentType = keyTypeOn(plan, mapping.key);
        const mismatch = !keyTypesFit(parentType, targetDef?.type);
        const reason =
          parentType === undefined
            ? `Missing plan key '${mapping.key}'`
            : !targetDef
            ? `Unknown condition key '${condKey}'`
            : mismatch
            ? `${parentType} ≠ ${targetDef.type}`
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
 * plan types (and their candidate plans), behaviours, and transition conditions
 * across the entire hierarchy.
 */
export function traceKeyAcrossHierarchy(
  project: AlicaProject,
  startPlanName: string,
  startKeyName: string
): KeyTraceHop[] {
  const hops: KeyTraceHop[] = [];
  const visitedDown = new Set<string>([`${startPlanName}\0${startKeyName}`]);
  const visitedUp = new Set<string>([`${startPlanName}\0${startKeyName}`]);

  // Traverse DOWN
  const downQueue: Array<{ planName: string; keyName: string; depth: number }> =
    [{ planName: startPlanName, keyName: startKeyName, depth: 0 }];
  while (downQueue.length > 0) {
    const cur = downQueue.shift()!;
    const plan = ownGet(project.plans, cur.planName);
    if (!plan) continue;
    const parentType = keyTypeOn(plan, cur.keyName);
    const fits = (board: KeyBoard, key: string, flow: "in" | "out") => {
      const type = keyTypeOn(board, key);
      return flow === "in"
        ? keyTypesFit(parentType, type)
        : keyTypesFit(type, parentType);
    };

    const pushDownTarget = (
      childRef: string,
      childKey: string,
      flow: "in" | "out"
    ) => {
      const target = resolveElementTarget(project, childRef);
      const childBoards = getElementBlackboards(project, childRef);
      const anyBoardMismatch =
        childBoards.length === 0 ||
        childBoards.some((board) => !fits(board, childKey, flow));
      hops.push({
        direction: "down",
        fromPlan: cur.planName,
        fromKey: cur.keyName,
        toKind: target.kind,
        toName: target.name,
        toKey: childKey,
        flow,
        typeMismatch: anyBoardMismatch,
        depth: cur.depth + 1,
      });

      if (target.kind === "plan") {
        const nextToken = `${target.name}\0${childKey}`;
        if (!visitedDown.has(nextToken)) {
          visitedDown.add(nextToken);
          downQueue.push({
            planName: target.name,
            keyName: childKey,
            depth: cur.depth + 1,
          });
        }
      } else if (target.kind === "plantype") {
        const pt = ownGet(project.plantypes, target.name);
        for (const candRef of pt?.plans ?? []) {
          const candTarget = resolveElementTarget(project, candRef);
          if (candTarget.kind !== "plan") continue;
          const candPlan = ownGet(project.plans, candTarget.name);
          if (!candPlan || keyTypeOn(candPlan, childKey) === undefined)
            continue;
          hops.push({
            direction: "down",
            fromPlan: target.name,
            fromKey: childKey,
            toKind: "plan",
            toName: candTarget.name,
            toKey: childKey,
            flow,
            typeMismatch: !fits(candPlan, childKey, flow),
            depth: cur.depth + 2,
          });
          const nextToken = `${candTarget.name}\0${childKey}`;
          if (!visitedDown.has(nextToken)) {
            visitedDown.add(nextToken);
            downQueue.push({
              planName: candTarget.name,
              keyName: childKey,
              depth: cur.depth + 2,
            });
          }
        }
      }
    };

    for (const state of Object.values(plan.states)) {
      for (const child of state.children) {
        for (const [childKey, mapping] of Object.entries(child.in)) {
          if (mapping.kind === "key" && mapping.key === cur.keyName) {
            pushDownTarget(child.ref, childKey, "in");
          }
        }
        for (const [parentKey, childKey] of Object.entries(child.out)) {
          if (parentKey === cur.keyName) {
            pushDownTarget(child.ref, childKey, "out");
          }
        }
      }
    }

    for (const tr of plan.transitions) {
      const resolvedCond = tr.condition
        ? resolveCondition(project, tr.condition)
        : undefined;
      const condBoard = getTransitionBoard(project, plan, tr);
      for (const [condKey, mapping] of Object.entries(tr.in)) {
        if (mapping.kind === "key" && mapping.key === cur.keyName) {
          hops.push({
            direction: "down",
            fromPlan: cur.planName,
            fromKey: cur.keyName,
            toKind: "condition",
            toName:
              resolvedCond?.name ?? tr.condition ?? `${tr.from} -> ${tr.to}`,
            toKey: condKey,
            flow: "in",
            typeMismatch: !fits(condBoard, condKey, "in"),
            depth: cur.depth + 1,
          });
        }
      }
    }
  }

  // Traverse UP into parent plans that map into this plan (directly or via a plantype)
  const upQueue: Array<{ planName: string; keyName: string; depth: number }> = [
    { planName: startPlanName, keyName: startKeyName, depth: 0 },
  ];
  while (upQueue.length > 0) {
    const cur = upQueue.shift()!;
    const childType = keyTypeOn(
      ownGet(project.plans, cur.planName),
      cur.keyName
    );

    for (const parentPlan of Object.values(project.plans)) {
      for (const state of Object.values(parentPlan.states)) {
        for (const child of state.children) {
          const target = resolveElementTarget(project, child.ref);
          let viaPlantype: string | null = null;
          if (target.kind === "plan" && target.name === cur.planName) {
            viaPlantype = null;
          } else if (target.kind === "plantype") {
            const pt = ownGet(project.plantypes, target.name);
            const containsCur = (pt?.plans ?? []).some((candRef) => {
              const cand = resolveElementTarget(project, candRef);
              return cand.kind === "plan" && cand.name === cur.planName;
            });
            if (!containsCur) continue;
            viaPlantype = target.name;
          } else {
            continue;
          }

          const recordUpHop = (parentKey: string, flow: "in" | "out") => {
            const parentType = keyTypeOn(parentPlan, parentKey);
            const compatible =
              flow === "in"
                ? keyTypesFit(parentType, childType)
                : keyTypesFit(childType, parentType);
            if (viaPlantype !== null) {
              // PlanTypes carry no blackboard of their own: validate this candidate's
              // own key directly against the parent receiver using the same std::any rule.
              hops.push({
                direction: "up",
                fromPlan: cur.planName,
                fromKey: cur.keyName,
                toKind: "plantype",
                toName: viaPlantype,
                toKey: cur.keyName,
                flow,
                typeMismatch: childType === undefined,
                depth: cur.depth + 1,
              });
              hops.push({
                direction: "up",
                fromPlan: viaPlantype,
                fromKey: cur.keyName,
                toKind: "plan",
                toName: parentPlan.name,
                toKey: parentKey,
                flow,
                typeMismatch: !compatible,
                depth: cur.depth + 2,
              });
              const nextToken = `${parentPlan.name}\0${parentKey}`;
              if (!visitedUp.has(nextToken)) {
                visitedUp.add(nextToken);
                upQueue.push({
                  planName: parentPlan.name,
                  keyName: parentKey,
                  depth: cur.depth + 2,
                });
              }
            } else {
              hops.push({
                direction: "up",
                fromPlan: cur.planName,
                fromKey: cur.keyName,
                toKind: "plan",
                toName: parentPlan.name,
                toKey: parentKey,
                flow,
                typeMismatch: !compatible,
                depth: cur.depth + 1,
              });
              const nextToken = `${parentPlan.name}\0${parentKey}`;
              if (!visitedUp.has(nextToken)) {
                visitedUp.add(nextToken);
                upQueue.push({
                  planName: parentPlan.name,
                  keyName: parentKey,
                  depth: cur.depth + 1,
                });
              }
            }
          };

          for (const [childKey, mapping] of Object.entries(child.in)) {
            if (
              childKey === cur.keyName &&
              mapping.kind === "key" &&
              mapping.key
            ) {
              recordUpHop(mapping.key, "in");
            }
          }
          for (const [parentKey, childKey] of Object.entries(child.out)) {
            if (childKey === cur.keyName) {
              recordUpHop(parentKey, "out");
            }
          }
        }
      }
    }
  }

  return hops;
}
