import {
  Document,
  Pair,
  Scalar,
  YAMLMap,
  YAMLSeq,
  isMap,
  isPair,
  isScalar,
  isSeq,
  visit,
} from "yaml";

import {
  ALICA_INT_MAX,
  type AlicaProject,
  type BlackboardKeyDef,
  type ElementKind,
  type EntryPointDef,
  type KeyMappingValue,
  type PlanDef,
  type PlanLayout,
  type Point2D,
  TERMINAL_KEY_RE,
  type TerminalKind,
  type TransitionDef,
  dict,
  dupKeys,
  ensureYamlMap,
  ensureYamlSeq,
  ownDelete,
  ownGet,
  ownHas,
  ownSet,
  parseAlicaYaml,
  parseYamlDocStrict,
  resolveCondition,
  resolveElementTarget,
  resolveTaskName,
  rewriteElementRef,
  rewriteNestedRef,
  scalarString,
  stringifyYamlDoc,
  transitionLabel,
  yamlMapDelete,
  yamlMapEntries,
  yamlMapGet,
  yamlMapHas,
  yamlMapRenameKey,
  yamlMapSet,
} from "./model.js";

function cloneLayout(
  layout: Record<string, PlanLayout>
): Record<string, PlanLayout> {
  const out = dict<PlanLayout>();
  for (const [planName, planLayout] of Object.entries(layout)) {
    const entryPoints = dict<Point2D>();
    for (const [k, pt] of Object.entries(planLayout.entryPoints)) {
      ownSet(entryPoints, k, { x: pt.x, y: pt.y });
    }
    const states = dict<Point2D>();
    for (const [k, pt] of Object.entries(planLayout.states)) {
      ownSet(states, k, { x: pt.x, y: pt.y });
    }
    let transitions: Record<string, Point2D[]> | undefined;
    if (planLayout.transitions) {
      transitions = dict<Point2D[]>();
      for (const [k, pts] of Object.entries(planLayout.transitions)) {
        ownSet(
          transitions,
          k,
          pts.map((pt) => ({ x: pt.x, y: pt.y }))
        );
      }
    }
    let transitionKeyRenames: Record<string, string> | undefined;
    if (planLayout.transitionKeyRenames) {
      transitionKeyRenames = dict<string>();
      for (const [oldK, newK] of Object.entries(
        planLayout.transitionKeyRenames
      )) {
        ownSet(transitionKeyRenames, oldK, newK);
      }
    }
    ownSet(out, planName, {
      entryPoints,
      states,
      ...(transitions ? { transitions } : {}),
      ...(transitionKeyRenames ? { transitionKeyRenames } : {}),
    });
  }
  return out;
}

function withUpdatedLayout(
  project: AlicaProject,
  updater: (layout: Record<string, PlanLayout>) => void
): AlicaProject {
  const nextLayout = cloneLayout(project.layout);
  updater(nextLayout);
  return {
    ...project,
    layout: nextLayout,
  };
}

function mutateYamlProject(
  project: AlicaProject,
  mutate: (doc: Document, root: YAMLMap) => boolean | void,
  updateLayout?: (
    layout: Record<string, PlanLayout>,
    nextProject: AlicaProject
  ) => void
): AlicaProject {
  const { doc, error } = parseYamlDocStrict(project.sourceYaml);
  if (error || !doc) return project;
  if (doc.contents === null || doc.contents === undefined) {
    doc.contents = new YAMLMap();
  }
  if (!isMap(doc.contents)) return project;
  const root = doc.contents;
  const res = mutate(doc, root);
  if (res === false) return project;

  const nextYaml = stringifyYamlDoc(doc, project.sourceYaml);
  const parsed = parseAlicaYaml(nextYaml);
  if (!parsed.project) return project;

  const nextLayout = cloneLayout(project.layout);
  if (updateLayout) {
    updateLayout(nextLayout, parsed.project);
  }
  parsed.project.layout = nextLayout;
  return parsed.project;
}

function getPlanMap(root: YAMLMap, planName: string): YAMLMap | null {
  const plansNode = yamlMapGet(root, "plans");
  if (!isMap(plansNode)) return null;
  const planNode = yamlMapGet(plansNode, planName);
  return isMap(planNode) ? planNode : null;
}

function parseArrowKey(arrow: string): { from: string; to: string } | null {
  const sepIdx = arrow.indexOf(" -> ");
  const altSepIdx = sepIdx === -1 ? arrow.indexOf("->") : sepIdx;
  if (altSepIdx === -1) return null;
  const sepLen = sepIdx === -1 ? 2 : 4;
  return {
    from: arrow.slice(0, altSepIdx).trim(),
    to: arrow.slice(altSepIdx + sepLen).trim(),
  };
}

interface AstTransitionEntry {
  id: string;
  item: YAMLMap;
  pair: Pair;
  from: string;
  to: string;
  key: string;
}

function readAstTransitions(planMap: YAMLMap): AstTransitionEntry[] {
  const trsNode = yamlMapGet(planMap, "transitions");
  if (!isSeq(trsNode)) return [];
  const raw: Array<{ item: YAMLMap; pair: Pair; from: string; to: string }> =
    [];
  for (const item of trsNode.items) {
    if (!isMap(item)) continue;
    const entries = yamlMapEntries(item);
    if (entries.length !== 1) continue;
    const [arrow, , pair] = entries[0]!;
    const parsed = parseArrowKey(arrow);
    if (!parsed) continue;
    raw.push({ item, pair, from: parsed.from, to: parsed.to });
  }
  const keys = dupKeys(
    raw.map((r) => transitionLabel(r)),
    " #"
  );
  return raw.map((r, idx) => ({
    ...r,
    id: `tr_${idx}`,
    key: keys[idx]!,
  }));
}

interface SyncMemberRef {
  trId: string | null;
  rawLabel: string;
  node: unknown;
}

interface SyncSnapshot {
  membersBySync: Map<string, SyncMemberRef[]>;
  itemToId: WeakMap<YAMLMap, string>;
  idToOldKey: Map<string, string>;
}

function snapshotPlanSyncs(planMap: YAMLMap): SyncSnapshot {
  const trs = readAstTransitions(planMap);
  const keyToId = new Map<string, string>();
  const idToOldKey = new Map<string, string>();
  const itemToId = new WeakMap<YAMLMap, string>();
  for (const tr of trs) {
    keyToId.set(tr.key, tr.id);
    idToOldKey.set(tr.id, tr.key);
    itemToId.set(tr.item, tr.id);
  }

  const membersBySync = new Map<string, SyncMemberRef[]>();
  const syncsNode = yamlMapGet(planMap, "synchronisations");
  if (isMap(syncsNode)) {
    for (const [sName, sVal] of yamlMapEntries(syncsNode)) {
      if (!isMap(sVal)) continue;
      const tList = yamlMapGet(sVal, "transitions");
      const members: SyncMemberRef[] = [];
      if (isSeq(tList)) {
        for (const item of tList.items) {
          const label = scalarString(item);
          if (label === undefined) continue;
          members.push({
            trId: keyToId.get(label) ?? null,
            rawLabel: label,
            node: item,
          });
        }
      }
      membersBySync.set(sName, members);
    }
  }
  return { membersBySync, itemToId, idToOldKey };
}

function remapLayoutTransitionBendPoints(
  planLayout: PlanLayout | undefined,
  oldToNew: Map<string, string>
): void {
  if (!planLayout?.transitions) return;
  const nextTrs = dict<Point2D[]>();
  const renames = planLayout.transitionKeyRenames
    ? { ...planLayout.transitionKeyRenames }
    : dict<string>();
  for (const [origKey, prevMapped] of Object.entries(renames)) {
    const chained = oldToNew.get(prevMapped);
    if (chained !== undefined) {
      ownSet(renames, origKey, chained);
    }
  }
  for (const [oldKey, pts] of Object.entries(planLayout.transitions)) {
    const mappedKey = oldToNew.get(oldKey);
    if (mappedKey !== undefined) {
      ownSet(nextTrs, mappedKey, pts);
      // Record the direct step as well as the chained one: the sidecar text holds
      // the original key before the first save and `oldKey` after it.
      if (mappedKey !== oldKey) {
        ownSet(renames, oldKey, mappedKey);
      }
    }
  }
  planLayout.transitions = nextTrs;
  if (Object.keys(renames).length > 0) {
    planLayout.transitionKeyRenames = renames;
  }
}

function rewritePlanSyncLabels(
  doc: Document,
  planMap: YAMLMap,
  snapshot: SyncSnapshot
): Map<string, string> {
  const currentTrs = readAstTransitions(planMap);
  const idToNewKey = new Map<string, string>();
  const oldToNew = new Map<string, string>();
  for (const tr of currentTrs) {
    const origId = snapshot.itemToId.get(tr.item);
    if (origId) {
      idToNewKey.set(origId, tr.key);
      const oldKey = snapshot.idToOldKey.get(origId);
      if (oldKey !== undefined) oldToNew.set(oldKey, tr.key);
    }
  }

  const syncsNode = yamlMapGet(planMap, "synchronisations");
  if (!isMap(syncsNode)) return oldToNew;

  for (const [sName, sVal] of yamlMapEntries(syncsNode)) {
    if (!isMap(sVal)) continue;
    const members = snapshot.membersBySync.get(sName);
    if (!members) continue;

    const surviving: Array<{ node: unknown; label: string }> = [];
    for (const m of members) {
      if (m.trId === null) {
        surviving.push({ node: m.node, label: m.rawLabel });
      } else {
        const nextKey = idToNewKey.get(m.trId);
        if (nextKey !== undefined) {
          surviving.push({ node: m.node, label: nextKey });
        }
      }
    }

    // Leave existing AST sequence untouched (preserving comments & flow/block style) when unchanged!
    const unchanged =
      surviving.length === members.length &&
      surviving.every((s, idx) => s.label === members[idx]!.rawLabel);
    if (unchanged) continue;

    const existingSeq = yamlMapGet(sVal, "transitions");
    const nextItems = surviving.map(({ node, label }) => {
      if (isScalar(node)) {
        node.value = label;
        return node;
      }
      return new Scalar(label);
    });
    if (isSeq(existingSeq)) {
      existingSeq.items = nextItems;
    } else {
      const seq = new YAMLSeq();
      seq.items = nextItems;
      yamlMapSet(doc, sVal, "transitions", seq);
    }
  }

  return oldToNew;
}

/** Quantifier maps of every condition object in a plan or transition. */
function readQuantifiers(node: YAMLMap): YAMLMap[] {
  const out: YAMLMap[] = [];
  visit(node, {
    Pair(_key, pair) {
      if (scalarString(pair.key) === "quantifiers" && isSeq(pair.value)) {
        out.push(...pair.value.items.filter((q): q is YAMLMap => isMap(q)));
      }
    },
  });
  return out;
}

/** Point quantifier scopes such as `state:Mark` or `ep:Defend` at renamed elements. */
function renameQuantifierScopes(
  doc: Document,
  planMap: YAMLMap,
  renames: Map<string, string>
): void {
  for (const quantifier of readQuantifiers(planMap)) {
    const next = renames.get(
      scalarString(yamlMapGet(quantifier, "scope")) ?? ""
    );
    if (next !== undefined) yamlMapSet(doc, quantifier, "scope", next);
  }
}

function readAstEntryPointKeys(planMap: YAMLMap): string[] {
  const eps = yamlMapGet(planMap, "entryPoints");
  if (!isSeq(eps)) return [];
  const tasks = eps.items
    .filter((ep) => isMap(ep))
    .map((ep) => scalarString(yamlMapGet(ep as YAMLMap, "task")) || "ep");
  return dupKeys(tasks, " #");
}

/**
 * Follow a renamed plan or behaviour in the guards that name a running child:
 * `child_success("X")`, `child_failure("X")` and the library's IsChildSuccess/Failure.
 */
function renameChildOutcomeGuards(
  project: AlicaProject,
  doc: Document,
  root: YAMLMap,
  oldName: string,
  newName: string
): void {
  for (const section of ["plans", "condition_repository"]) {
    const node = yamlMapGet(root, section);
    if (!isMap(node)) continue;
    visit(node, {
      Scalar(_key, scalar) {
        if (typeof scalar.value !== "string") return;
        scalar.value = scalar.value.replace(
          /\b(child_(?:success|failure)\s*\(\s*)(["'])(.*?)\2/g,
          (match, call: string, quote: string, name: string) =>
            name === oldName ? `${call}${quote}${newName}${quote}` : match
        );
      },
    });
  }
  const plansMap = yamlMapGet(root, "plans");
  if (!isMap(plansMap)) return;
  for (const [, planMap] of yamlMapEntries(plansMap)) {
    if (!isMap(planMap)) continue;
    for (const { pair } of readAstTransitions(planMap)) {
      if (!isMap(pair.value)) continue;
      const ref = scalarString(yamlMapGet(pair.value, "condition")) ?? "";
      const name = resolveCondition(project, ref)?.name ?? "";
      const inMap = yamlMapGet(pair.value, "in");
      if (!/^IsChild(Success|Failure)$/.test(name) || !isMap(inMap)) continue;
      const source = yamlMapGet(inMap, "childName");
      if (
        isMap(source) &&
        scalarString(yamlMapGet(source, "value")) === oldName
      ) {
        yamlMapSet(doc, source, "value", newName);
      }
    }
  }
}

function ensureTaskInAst(doc: Document, root: YAMLMap, taskName: string): void {
  const taskRepo = ensureYamlMap(doc, root, "task_repository");
  const tasksNode = yamlMapGet(taskRepo, "tasks");
  if (isSeq(tasksNode)) {
    for (const item of tasksNode.items) {
      if (scalarString(item) === taskName) return;
      if (isMap(item)) {
        const entries = yamlMapEntries(item);
        if (entries.length === 1 && entries[0]![0] === taskName) return;
      }
    }
    tasksNode.items.push(new Scalar(taskName));
  } else if (isMap(tasksNode)) {
    if (!yamlMapHas(tasksNode, taskName)) {
      yamlMapSet(doc, tasksNode, taskName, new YAMLMap());
    }
  } else {
    const seq = new YAMLSeq();
    seq.items.push(new Scalar(taskName));
    yamlMapSet(doc, taskRepo, "tasks", seq);
  }
}

function buildMappingNode(mapping: KeyMappingValue): Scalar | YAMLMap {
  if (mapping.kind === "key") {
    return new Scalar(mapping.key ?? "");
  }
  const m = new YAMLMap();
  m.items.push(new Pair(new Scalar("value"), new Scalar(mapping.value ?? "")));
  return m;
}

function getStateChildrenSeq(
  doc: Document,
  statesMap: YAMLMap,
  stateName: string,
  createIfEmpty: boolean
): YAMLSeq | null {
  const stateVal = yamlMapGet(statesMap, stateName);
  if (isSeq(stateVal)) return stateVal;
  if (isMap(stateVal)) {
    const existing = yamlMapGet(stateVal, "children");
    if (isSeq(existing)) return existing;
    if (!createIfEmpty) return null;
    const created = new YAMLSeq();
    yamlMapSet(doc, stateVal, "children", created);
    return created;
  }
  if (!createIfEmpty) return null;
  const created = new YAMLSeq();
  yamlMapSet(doc, statesMap, stateName, created);
  return created;
}

export function snapPoint(point: Point2D, grid = 20): Point2D {
  return {
    x: Math.round(point.x / grid) * grid,
    y: Math.round(point.y / grid) * grid,
  };
}

/**
 * Deterministic layered topological auto-arrange for a plan canvas.
 * Entry points are keyed by occurrence-qualified `ep.key` (compatible with alicaplan
 * layout files and duplicate task entry points).
 */
export function computeAutoLayout(plan: PlanDef): PlanLayout {
  const entryPoints = dict<Point2D>();
  const states = dict<Point2D>();

  const stateNames = Object.keys(plan.states);
  const depth = new Map<string, number>();
  const queue: string[] = [];

  plan.entryPoints.forEach((ep, idx) => {
    ownSet(entryPoints, ep.key, { x: 80, y: 100 + idx * 140 });
    if (ownHas(plan.states, ep.state) && !depth.has(ep.state)) {
      depth.set(ep.state, 0);
      queue.push(ep.state);
    }
  });

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curDepth = depth.get(cur) ?? 0;
    for (const tr of plan.transitions) {
      if (tr.from === cur && ownHas(plan.states, tr.to) && !depth.has(tr.to)) {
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
      const st = ownGet(plan.states, stName)!;
      ownSet(states, stName, { x: 280 + colIdx * 250, y: cursorY });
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
  const plan = ownGet(project.plans, planName);
  if (!plan) return project;
  return withUpdatedLayout(project, (layout) => {
    const prevTransitions = ownGet(layout, planName)?.transitions;
    const arranged = computeAutoLayout(plan);
    if (prevTransitions) {
      arranged.transitions = prevTransitions;
    }
    ownSet(layout, planName, arranged);
  });
}

function samePoint(a: Point2D | undefined, b: Point2D): boolean {
  return a !== undefined && a.x === b.x && a.y === b.y;
}

export function moveStateNode(
  project: AlicaProject,
  planName: string,
  stateName: string,
  pos: Point2D
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  if (!plan || !ownHas(plan.states, stateName)) return project;
  const at = (ownGet(project.layout, planName) ?? computeAutoLayout(plan))
    .states;
  if (samePoint(ownGet(at, stateName), pos)) return project;
  return withUpdatedLayout(project, (layout) => {
    let planLayout = ownGet(layout, planName);
    if (!planLayout) {
      planLayout = computeAutoLayout(plan);
      ownSet(layout, planName, planLayout);
    }
    ownSet(planLayout.states, stateName, { x: pos.x, y: pos.y });
  });
}

export function moveEntryPointNode(
  project: AlicaProject,
  planName: string,
  epKey: string,
  pos: Point2D
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  if (!plan) return project;
  const at = (ownGet(project.layout, planName) ?? computeAutoLayout(plan))
    .entryPoints;
  if (samePoint(ownGet(at, epKey), pos)) return project;
  return withUpdatedLayout(project, (layout) => {
    let planLayout = ownGet(layout, planName);
    if (!planLayout) {
      planLayout = computeAutoLayout(plan);
      ownSet(layout, planName, planLayout);
    }
    ownSet(planLayout.entryPoints, epKey, { x: pos.x, y: pos.y });
  });
}

export function addState(
  project: AlicaProject,
  planName: string,
  stateName: string,
  terminal?: TerminalKind
): AlicaProject {
  const trimmed = stateName.trim();
  const plan = ownGet(project.plans, planName);
  if (!plan || !trimmed || ownHas(plan.states, trimmed)) return project;
  const kwMatch = TERMINAL_KEY_RE.exec(trimmed);
  const effectiveTerminal: TerminalKind | undefined =
    terminal ?? (kwMatch ? (kwMatch[1] as TerminalKind) : undefined);
  if (kwMatch && terminal && kwMatch[1] !== terminal) return project;
  if (plan.master && effectiveTerminal) return project;

  return mutateYamlProject(
    project,
    (doc, root) => {
      const planMap = getPlanMap(root, planName);
      if (!planMap) return false;
      const statesMap = ensureYamlMap(doc, planMap, "states");
      if (yamlMapHas(statesMap, trimmed)) return false;
      if (effectiveTerminal) {
        if (kwMatch && kwMatch[1] === effectiveTerminal) {
          yamlMapSet(doc, statesMap, trimmed, new Scalar(null));
        } else {
          const m = new YAMLMap();
          m.items.push(
            new Pair(new Scalar("terminal"), new Scalar(effectiveTerminal))
          );
          yamlMapSet(doc, statesMap, trimmed, m);
        }
      } else {
        const seq = new YAMLSeq();
        seq.flow = true;
        yamlMapSet(doc, statesMap, trimmed, seq);
      }
      return true;
    },
    (layout) => {
      const planLayout = ownGet(layout, planName) ?? computeAutoLayout(plan);
      const existingCount = Object.keys(planLayout.states).length;
      ownSet(planLayout.states, trimmed, {
        x: 280 + (existingCount % 4) * 240,
        y: 120 + Math.floor(existingCount / 4) * 160,
      });
      ownSet(layout, planName, planLayout);
    }
  );
}

export function renameState(
  project: AlicaProject,
  planName: string,
  oldName: string,
  newName: string
): AlicaProject {
  const trimmed = newName.trim();
  const plan = ownGet(project.plans, planName);
  if (
    !plan ||
    !trimmed ||
    oldName === trimmed ||
    !ownHas(plan.states, oldName) ||
    ownHas(plan.states, trimmed)
  ) {
    return project;
  }
  const existingState = ownGet(plan.states, oldName)!;
  const kwMatch = TERMINAL_KEY_RE.exec(trimmed);
  if (kwMatch && existingState.terminal !== kwMatch[1]) {
    return project;
  }

  let transitionRemap = new Map<string, string>();

  return mutateYamlProject(
    project,
    (doc, root) => {
      const planMap = getPlanMap(root, planName);
      if (!planMap) return false;
      const statesMap = yamlMapGet(planMap, "states");
      if (!isMap(statesMap)) return false;

      const syncSnap = snapshotPlanSyncs(planMap);

      if (!yamlMapRenameKey(statesMap, oldName, trimmed)) return false;

      // If oldName was a keyword terminal (`success: null`) renamed to a non-keyword name,
      // materialize explicit `terminal: success` so semantics are preserved.
      const oldKw = TERMINAL_KEY_RE.exec(oldName);
      if (oldKw && !kwMatch) {
        const val = yamlMapGet(statesMap, trimmed);
        if (!isMap(val)) {
          const m = new YAMLMap();
          m.items.push(new Pair(new Scalar("terminal"), new Scalar(oldKw[1])));
          yamlMapSet(doc, statesMap, trimmed, m);
        } else if (!yamlMapHas(val, "terminal")) {
          yamlMapSet(doc, val, "terminal", oldKw[1]);
        }
      }

      const epsNode = yamlMapGet(planMap, "entryPoints");
      if (isSeq(epsNode)) {
        for (const epItem of epsNode.items) {
          if (
            isMap(epItem) &&
            scalarString(yamlMapGet(epItem, "state")) === oldName
          ) {
            yamlMapSet(doc, epItem, "state", trimmed);
          }
        }
      }

      renameQuantifierScopes(
        doc,
        planMap,
        new Map([[`state:${oldName}`, `state:${trimmed}`]])
      );

      const trs = readAstTransitions(planMap);
      for (const tr of trs) {
        const nextFrom = tr.from === oldName ? trimmed : tr.from;
        const nextTo = tr.to === oldName ? trimmed : tr.to;
        if (nextFrom !== tr.from || nextTo !== tr.to) {
          const nextArrow = `${nextFrom} -> ${nextTo}`;
          if (isScalar(tr.pair.key)) {
            tr.pair.key.value = nextArrow;
          } else {
            tr.pair.key = new Scalar(nextArrow);
          }
        }
      }

      transitionRemap = rewritePlanSyncLabels(doc, planMap, syncSnap);
      return true;
    },
    (layout) => {
      const planLayout = ownGet(layout, planName);
      if (planLayout && ownHas(planLayout.states, oldName)) {
        ownSet(planLayout.states, trimmed, ownGet(planLayout.states, oldName)!);
        ownDelete(planLayout.states, oldName);
      }
      remapLayoutTransitionBendPoints(planLayout, transitionRemap);
    }
  );
}

export function deleteState(
  project: AlicaProject,
  planName: string,
  stateName: string
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  if (!plan || !ownHas(plan.states, stateName)) return project;

  let transitionRemap = new Map<string, string>();

  return mutateYamlProject(
    project,
    (doc, root) => {
      const planMap = getPlanMap(root, planName);
      if (!planMap) return false;
      const statesMap = yamlMapGet(planMap, "states");
      if (!isMap(statesMap)) return false;

      const syncSnap = snapshotPlanSyncs(planMap);
      if (!yamlMapDelete(statesMap, stateName)) return false;

      const epsNode = yamlMapGet(planMap, "entryPoints");
      if (isSeq(epsNode)) {
        epsNode.items = epsNode.items.filter(
          (epItem) =>
            !(
              isMap(epItem) &&
              scalarString(yamlMapGet(epItem, "state")) === stateName
            )
        );
      }

      const trsNode = yamlMapGet(planMap, "transitions");
      if (isSeq(trsNode)) {
        trsNode.items = trsNode.items.filter((item) => {
          if (!isMap(item)) return true;
          const entries = yamlMapEntries(item);
          if (entries.length !== 1) return true;
          const parsed = parseArrowKey(entries[0]![0]);
          if (!parsed) return true;
          return parsed.from !== stateName && parsed.to !== stateName;
        });
      }

      transitionRemap = rewritePlanSyncLabels(doc, planMap, syncSnap);
      return true;
    },
    (layout) => {
      const planLayout = ownGet(layout, planName);
      if (planLayout) {
        ownDelete(planLayout.states, stateName);
        remapLayoutTransitionBendPoints(planLayout, transitionRemap);
      }
    }
  );
}

export function addTransition(
  project: AlicaProject,
  planName: string,
  tr: Omit<TransitionDef, "id" | "key">
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  if (!plan || !ownHas(plan.states, tr.from) || !ownHas(plan.states, tr.to))
    return project;

  return mutateYamlProject(project, (doc, root) => {
    const planMap = getPlanMap(root, planName);
    if (!planMap) return false;
    const trsSeq = ensureYamlSeq(doc, planMap, "transitions");

    const arrow = `${tr.from} -> ${tr.to}`;
    const hasIn = Object.keys(tr.in).length > 0;
    const hasOut = Object.keys(tr.out).length > 0;
    const hasBb = tr.blackboard && Object.keys(tr.blackboard).length > 0;
    const trMap = new YAMLMap();

    if (tr.condition && tr.expr === undefined && !hasIn && !hasOut && !hasBb) {
      trMap.items.push(new Pair(new Scalar(arrow), new Scalar(tr.condition)));
    } else {
      const body = new YAMLMap();
      if (tr.condition !== undefined) {
        body.items.push(
          new Pair(new Scalar("condition"), new Scalar(tr.condition))
        );
      }
      if (tr.expr !== undefined) {
        body.items.push(new Pair(new Scalar("expr"), new Scalar(tr.expr)));
      }
      if (hasIn) {
        const inMap = new YAMLMap();
        for (const [k, v] of Object.entries(tr.in)) {
          inMap.items.push(new Pair(new Scalar(k), buildMappingNode(v)));
        }
        body.items.push(new Pair(new Scalar("in"), inMap));
      }
      if (hasOut) {
        const outMap = new YAMLMap();
        for (const [k, v] of Object.entries(tr.out)) {
          outMap.items.push(new Pair(new Scalar(k), new Scalar(v)));
        }
        body.items.push(new Pair(new Scalar("out"), outMap));
      }
      trMap.items.push(new Pair(new Scalar(arrow), body));
    }

    trsSeq.items.push(trMap);
    return true;
  });
}

export function updateTransition(
  project: AlicaProject,
  planName: string,
  transitionId: string,
  patch: Partial<Omit<TransitionDef, "id" | "key">>
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  if (!plan) return project;
  const idx = plan.transitions.findIndex((t) => t.id === transitionId);
  if (idx === -1) return project;

  let transitionRemap = new Map<string, string>();

  return mutateYamlProject(
    project,
    (doc, root) => {
      const planMap = getPlanMap(root, planName);
      if (!planMap) return false;
      const syncSnap = snapshotPlanSyncs(planMap);
      const trs = readAstTransitions(planMap);
      const target = trs[idx];
      if (!target) return false;

      const nextFrom = patch.from ?? target.from;
      const nextTo = patch.to ?? target.to;
      if (!ownHas(plan.states, nextFrom) || !ownHas(plan.states, nextTo))
        return false;
      if (nextFrom !== target.from || nextTo !== target.to) {
        const nextArrow = `${nextFrom} -> ${nextTo}`;
        if (isScalar(target.pair.key)) {
          target.pair.key.value = nextArrow;
        } else {
          target.pair.key = new Scalar(nextArrow);
        }
      }

      const ensureBodyMap = (): YAMLMap => {
        if (isMap(target.pair.value)) return target.pair.value;
        const body = new YAMLMap();
        const existingCond = scalarString(target.pair.value);
        if (existingCond !== undefined) {
          body.items.push(
            new Pair(new Scalar("condition"), new Scalar(existingCond))
          );
        }
        target.pair.value = body;
        return body;
      };

      if ("condition" in patch) {
        if (patch.condition === undefined) {
          if (isMap(target.pair.value))
            yamlMapDelete(target.pair.value, "condition");
        } else if (
          isScalar(target.pair.value) &&
          !("expr" in patch) &&
          !("in" in patch) &&
          !("out" in patch)
        ) {
          target.pair.value.value = patch.condition;
        } else {
          yamlMapSet(doc, ensureBodyMap(), "condition", patch.condition);
        }
      }
      if ("expr" in patch) {
        const body = ensureBodyMap();
        if (patch.expr === undefined) {
          yamlMapDelete(body, "expr");
        } else {
          yamlMapSet(doc, body, "expr", patch.expr);
        }
      }
      if ("in" in patch && patch.in) {
        const body = ensureBodyMap();
        if (Object.keys(patch.in).length === 0) {
          yamlMapDelete(body, "in");
        } else {
          const inMap = new YAMLMap();
          for (const [k, v] of Object.entries(patch.in)) {
            inMap.items.push(new Pair(new Scalar(k), buildMappingNode(v)));
          }
          yamlMapSet(doc, body, "in", inMap);
        }
      }
      if ("out" in patch && patch.out) {
        const body = ensureBodyMap();
        if (Object.keys(patch.out).length === 0) {
          yamlMapDelete(body, "out");
        } else {
          const outMap = new YAMLMap();
          for (const [k, v] of Object.entries(patch.out)) {
            outMap.items.push(new Pair(new Scalar(k), new Scalar(v)));
          }
          yamlMapSet(doc, body, "out", outMap);
        }
      }

      transitionRemap = rewritePlanSyncLabels(doc, planMap, syncSnap);
      return true;
    },
    (layout) => {
      remapLayoutTransitionBendPoints(
        ownGet(layout, planName),
        transitionRemap
      );
    }
  );
}

export function deleteTransition(
  project: AlicaProject,
  planName: string,
  transitionId: string
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  if (!plan) return project;
  const idx = plan.transitions.findIndex((t) => t.id === transitionId);
  if (idx === -1) return project;

  let transitionRemap = new Map<string, string>();

  return mutateYamlProject(
    project,
    (doc, root) => {
      const planMap = getPlanMap(root, planName);
      if (!planMap) return false;
      const syncSnap = snapshotPlanSyncs(planMap);
      const trsNode = yamlMapGet(planMap, "transitions");
      if (!isSeq(trsNode)) return false;
      const trs = readAstTransitions(planMap);
      const target = trs[idx];
      if (!target) return false;
      const seqIdx = trsNode.items.indexOf(target.item);
      if (seqIdx === -1) return false;
      trsNode.items.splice(seqIdx, 1);

      transitionRemap = rewritePlanSyncLabels(doc, planMap, syncSnap);
      return true;
    },
    (layout) => {
      remapLayoutTransitionBendPoints(
        ownGet(layout, planName),
        transitionRemap
      );
    }
  );
}

export function addEntryPoint(
  project: AlicaProject,
  planName: string,
  ep: Omit<EntryPointDef, "key">
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  const taskName = ep.task.trim();
  if (!plan || !taskName || !ownHas(plan.states, ep.state)) return project;

  return mutateYamlProject(project, (doc, root) => {
    const planMap = getPlanMap(root, planName);
    if (!planMap) return false;
    if (resolveTaskName(project, taskName) === null) {
      ensureTaskInAst(doc, root, taskName);
    }
    const epsSeq = ensureYamlSeq(doc, planMap, "entryPoints");
    const epMap = new YAMLMap();
    epMap.items.push(new Pair(new Scalar("task"), new Scalar(taskName)));
    epMap.items.push(new Pair(new Scalar("state"), new Scalar(ep.state)));
    if (ep.min !== 0) {
      epMap.items.push(new Pair(new Scalar("min"), new Scalar(ep.min)));
    }
    if (ep.max < ALICA_INT_MAX) {
      epMap.items.push(new Pair(new Scalar("max"), new Scalar(ep.max)));
    }
    if (ep.successRequired) {
      epMap.items.push(
        new Pair(new Scalar("successRequired"), new Scalar(true))
      );
    }
    epsSeq.items.push(epMap);
    return true;
  });
}

export function deleteEntryPoint(
  project: AlicaProject,
  planName: string,
  index: number
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  if (!plan || index < 0 || index >= plan.entryPoints.length) return project;

  const oldKeys = plan.entryPoints.map((e) => e.key);

  return mutateYamlProject(
    project,
    (doc, root) => {
      const planMap = getPlanMap(root, planName);
      if (!planMap) return false;
      const epsNode = yamlMapGet(planMap, "entryPoints");
      if (!isSeq(epsNode)) return false;
      let seen = 0;
      const seqIdx = epsNode.items.findIndex((item) => {
        if (!isMap(item)) return false;
        return seen++ === index;
      });
      if (seqIdx === -1) return false;
      epsNode.items.splice(seqIdx, 1);
      const kept = oldKeys.filter((_, i) => i !== index);
      renameQuantifierScopes(
        doc,
        planMap,
        new Map(
          readAstEntryPointKeys(planMap).map((key, i) => [
            `ep:${kept[i]}`,
            `ep:${key}`,
          ])
        )
      );
      return true;
    },
    (layout, nextProject) => {
      const planLayout = ownGet(layout, planName);
      const nextPlan = ownGet(nextProject.plans, planName);
      if (!planLayout || !nextPlan) return;
      const nextEpPositions = dict<Point2D>();
      let nextIdx = 0;
      for (let i = 0; i < oldKeys.length; i++) {
        if (i === index) continue;
        const oldPos = ownGet(planLayout.entryPoints, oldKeys[i]!);
        const newKey = nextPlan.entryPoints[nextIdx]?.key;
        if (oldPos && newKey) {
          ownSet(nextEpPositions, newKey, oldPos);
        }
        nextIdx++;
      }
      planLayout.entryPoints = nextEpPositions;
    }
  );
}

export function addChildToState(
  project: AlicaProject,
  planName: string,
  stateName: string,
  ref: string
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  const st = ownGet(plan?.states, stateName);
  if (!plan || !st || st.terminal) return project;

  return mutateYamlProject(project, (doc, root) => {
    const planMap = getPlanMap(root, planName);
    if (!planMap) return false;
    const statesMap = yamlMapGet(planMap, "states");
    if (!isMap(statesMap)) return false;
    const seq = getStateChildrenSeq(doc, statesMap, stateName, true);
    if (!seq) return false;
    seq.items.push(new Scalar(ref));
    return true;
  });
}

export function removeChildFromState(
  project: AlicaProject,
  planName: string,
  stateName: string,
  childIndex: number
): AlicaProject {
  const st = ownGet(ownGet(project.plans, planName)?.states, stateName);
  if (!st || childIndex < 0 || childIndex >= st.children.length) return project;

  return mutateYamlProject(project, (doc, root) => {
    const planMap = getPlanMap(root, planName);
    if (!planMap) return false;
    const statesMap = yamlMapGet(planMap, "states");
    if (!isMap(statesMap)) return false;
    const seq = getStateChildrenSeq(doc, statesMap, stateName, false);
    if (!seq || childIndex >= seq.items.length) return false;
    seq.items.splice(childIndex, 1);
    return true;
  });
}

function getOrUpgradeChildOptionsMap(
  doc: Document,
  seq: YAMLSeq,
  childIndex: number
): YAMLMap | null {
  const item = seq.items[childIndex];
  if (isScalar(item) && typeof item.value === "string") {
    const opts = new YAMLMap();
    const wrapper = new YAMLMap();
    wrapper.items.push(new Pair(new Scalar(item.value), opts));
    seq.items[childIndex] = wrapper;
    return opts;
  }
  if (isMap(item)) {
    const entries = yamlMapEntries(item);
    if (entries.length !== 1) return null;
    const [ref, optsVal] = entries[0]!;
    if (isMap(optsVal)) return optsVal;
    const opts = new YAMLMap();
    yamlMapSet(doc, item, ref, opts);
    return opts;
  }
  return null;
}

export function setChildInMapping(
  project: AlicaProject,
  planName: string,
  stateName: string,
  childIndex: number,
  childKey: string,
  mapping: KeyMappingValue | null
): AlicaProject {
  const st = ownGet(ownGet(project.plans, planName)?.states, stateName);
  if (!st || !st.children[childIndex]) return project;

  return mutateYamlProject(project, (doc, root) => {
    const planMap = getPlanMap(root, planName);
    if (!planMap) return false;
    const statesMap = yamlMapGet(planMap, "states");
    if (!isMap(statesMap)) return false;
    const seq = getStateChildrenSeq(doc, statesMap, stateName, false);
    if (!seq || childIndex >= seq.items.length) return false;
    const opts = getOrUpgradeChildOptionsMap(doc, seq, childIndex);
    if (!opts) return false;

    if (mapping === null) {
      const inMap = yamlMapGet(opts, "in");
      if (isMap(inMap)) {
        yamlMapDelete(inMap, childKey);
        if (inMap.items.length === 0) yamlMapDelete(opts, "in");
      }
    } else {
      const inMap = ensureYamlMap(doc, opts, "in");
      yamlMapSet(doc, inMap, childKey, buildMappingNode(mapping));
    }
    return true;
  });
}

export function setChildOutMapping(
  project: AlicaProject,
  planName: string,
  stateName: string,
  childIndex: number,
  parentKey: string,
  childKey: string | null
): AlicaProject {
  const st = ownGet(ownGet(project.plans, planName)?.states, stateName);
  if (!st || !st.children[childIndex]) return project;

  return mutateYamlProject(project, (doc, root) => {
    const planMap = getPlanMap(root, planName);
    if (!planMap) return false;
    const statesMap = yamlMapGet(planMap, "states");
    if (!isMap(statesMap)) return false;
    const seq = getStateChildrenSeq(doc, statesMap, stateName, false);
    if (!seq || childIndex >= seq.items.length) return false;
    const opts = getOrUpgradeChildOptionsMap(doc, seq, childIndex);
    if (!opts) return false;

    if (childKey === null) {
      const outMap = yamlMapGet(opts, "out");
      if (isMap(outMap)) {
        yamlMapDelete(outMap, parentKey);
        if (outMap.items.length === 0) yamlMapDelete(opts, "out");
      }
    } else {
      const outMap = ensureYamlMap(doc, opts, "out");
      yamlMapSet(doc, outMap, parentKey, childKey);
    }
    return true;
  });
}

export function addBlackboardKey(
  project: AlicaProject,
  planName: string,
  keyDef: BlackboardKeyDef
): AlicaProject {
  const trimmed = keyDef.name.trim();
  const plan = ownGet(project.plans, planName);
  if (!plan || !trimmed || ownHas(plan.blackboard, trimmed)) return project;

  return mutateYamlProject(project, (doc, root) => {
    const planMap = getPlanMap(root, planName);
    if (!planMap) return false;
    const bbMap = ensureYamlMap(doc, planMap, "blackboard");
    if (yamlMapHas(bbMap, trimmed)) return false;
    if (!keyDef.access && keyDef.default === undefined) {
      yamlMapSet(doc, bbMap, trimmed, keyDef.type);
    } else {
      const spec = new YAMLMap();
      spec.items.push(new Pair(new Scalar("type"), new Scalar(keyDef.type)));
      if (keyDef.access) {
        spec.items.push(
          new Pair(new Scalar("access"), new Scalar(keyDef.access))
        );
      }
      if (keyDef.default !== undefined) {
        spec.items.push(
          new Pair(new Scalar("default"), new Scalar(keyDef.default))
        );
      }
      yamlMapSet(doc, bbMap, trimmed, spec);
    }
    return true;
  });
}

export function deleteBlackboardKey(
  project: AlicaProject,
  planName: string,
  keyName: string
): AlicaProject {
  const plan = ownGet(project.plans, planName);
  if (!plan || !ownHas(plan.blackboard, keyName)) return project;

  return mutateYamlProject(project, (_doc, root) => {
    const planMap = getPlanMap(root, planName);
    if (!planMap) return false;
    const bbMap = yamlMapGet(planMap, "blackboard");
    if (!isMap(bbMap)) return false;
    return yamlMapDelete(bbMap, keyName);
  });
}

export function updateRolePriority(
  project: AlicaProject,
  roleName: string,
  taskName: string,
  priority: number
): AlicaProject {
  if (!ownHas(project.roles, roleName) || !Number.isFinite(priority))
    return project;
  const clamped = Math.max(0, Math.min(1, priority));

  return mutateYamlProject(project, (doc, root) => {
    const rsNode = yamlMapGet(root, "roleset");
    if (!isMap(rsNode)) return false;
    const rolesNode = yamlMapGet(rsNode, "roles");
    if (!isMap(rolesNode)) return false;
    const roleNode = ensureYamlMap(doc, rolesNode, roleName);
    const priosMap = ensureYamlMap(doc, roleNode, "priorities");
    // Match alicaplan's last-entry-wins rule: update the final matching key and
    // collapse any earlier shadowed duplicates for the same task.
    const matchingKeys: string[] = [];
    for (const [existingKey] of yamlMapEntries(priosMap)) {
      if (
        existingKey === taskName ||
        resolveTaskName(project, existingKey) === taskName
      ) {
        matchingKeys.push(existingKey);
      }
    }
    const targetKey =
      matchingKeys.length > 0
        ? matchingKeys[matchingKeys.length - 1]!
        : taskName;
    for (let i = 0; i < matchingKeys.length - 1; i++) {
      yamlMapDelete(priosMap, matchingKeys[i]!);
    }
    yamlMapSet(doc, priosMap, targetKey, clamped);
    return true;
  });
}

function rewriteChildRefsInStateSeq(
  project: AlicaProject,
  seq: YAMLSeq,
  targetKind: "plan" | "behaviour",
  oldName: string,
  newName: string
): void {
  for (const item of seq.items) {
    if (isScalar(item) && typeof item.value === "string") {
      const target = resolveElementTarget(project, item.value);
      if (target.kind === targetKind && target.name === oldName) {
        item.value = rewriteElementRef(item.value, newName);
      }
    } else if (isMap(item)) {
      const entries = yamlMapEntries(item);
      if (entries.length === 1) {
        const [rawRef, , pair] = entries[0]!;
        const target = resolveElementTarget(project, rawRef);
        if (target.kind === targetKind && target.name === oldName) {
          const nextRef = rewriteElementRef(rawRef, newName);
          if (isScalar(pair.key)) {
            pair.key.value = nextRef;
          } else {
            pair.key = new Scalar(nextRef);
          }
        }
      }
    }
  }
}

function rewriteConditionField(
  project: AlicaProject,
  doc: Document,
  node: unknown,
  oldName: string,
  newName: string
): void {
  if (!isMap(node)) return;
  const condRef = scalarString(yamlMapGet(node, "condition"));
  if (
    condRef !== undefined &&
    resolveCondition(project, condRef)?.name === oldName
  ) {
    yamlMapSet(doc, node, "condition", rewriteNestedRef(condRef, newName));
  }
}

/** Children are referenced by bare name, so a name shared across kinds is ambiguous. */
function elementNameCount(project: AlicaProject, name: string): number {
  return [
    project.plans,
    project.behaviours,
    project.plantypes,
    project.placeholders,
  ].filter((elements) => ownHas(elements, name)).length;
}

function isElementNameTaken(project: AlicaProject, name: string): boolean {
  return elementNameCount(project, name) > 0;
}

/** Reference to an element, with its extension when the bare name is ambiguous. */
export function childRefFor(
  project: AlicaProject,
  kind: Exclude<ElementKind, "unknown">,
  name: string
): string {
  if (elementNameCount(project, name) <= 1) return name;
  const ext = {
    plan: ".pml",
    behaviour: ".beh",
    plantype: ".pty",
    placeholder: ".plh",
  }[kind];
  return `${name}${ext}`;
}

export function renameElementProjectWide(
  project: AlicaProject,
  kind: "plan" | "behaviour" | "task" | "condition" | "role",
  oldName: string,
  newName: string
): AlicaProject {
  const trimmed = newName.trim();
  if (!trimmed || oldName === trimmed) return project;

  if (kind === "plan") {
    if (!ownHas(project.plans, oldName) || isElementNameTaken(project, trimmed))
      return project;
    return mutateYamlProject(
      project,
      (doc, root) => {
        const plansMap = yamlMapGet(root, "plans");
        if (!isMap(plansMap) || !yamlMapRenameKey(plansMap, oldName, trimmed))
          return false;
        if (!ownHas(project.behaviours, oldName)) {
          renameChildOutcomeGuards(project, doc, root, oldName, trimmed);
        }

        for (const [, pVal] of yamlMapEntries(plansMap)) {
          if (!isMap(pVal)) continue;
          const statesMap = yamlMapGet(pVal, "states");
          if (!isMap(statesMap)) continue;
          for (const [, stVal] of yamlMapEntries(statesMap)) {
            if (isSeq(stVal)) {
              rewriteChildRefsInStateSeq(
                project,
                stVal,
                "plan",
                oldName,
                trimmed
              );
            } else if (isMap(stVal)) {
              const childrenSeq = yamlMapGet(stVal, "children");
              if (isSeq(childrenSeq)) {
                rewriteChildRefsInStateSeq(
                  project,
                  childrenSeq,
                  "plan",
                  oldName,
                  trimmed
                );
              }
            }
          }
        }

        const ptsMap = yamlMapGet(root, "plantypes");
        if (isMap(ptsMap)) {
          for (const [, ptVal] of yamlMapEntries(ptsMap)) {
            if (!isMap(ptVal)) continue;
            const ptPlans = yamlMapGet(ptVal, "plans");
            if (isSeq(ptPlans)) {
              rewriteChildRefsInStateSeq(
                project,
                ptPlans,
                "plan",
                oldName,
                trimmed
              );
            } else if (isMap(ptPlans)) {
              for (const [rawRef, , pair] of yamlMapEntries(ptPlans)) {
                const target = resolveElementTarget(project, rawRef);
                if (target.kind === "plan" && target.name === oldName) {
                  const nextRef = rewriteElementRef(rawRef, trimmed);
                  if (isScalar(pair.key)) pair.key.value = nextRef;
                  else pair.key = new Scalar(nextRef);
                }
              }
            }
          }
        }
        return true;
      },
      (layout) => {
        if (ownHas(layout, oldName)) {
          ownSet(layout, trimmed, ownGet(layout, oldName)!);
          ownDelete(layout, oldName);
        }
      }
    );
  }

  if (kind === "behaviour") {
    if (
      !ownHas(project.behaviours, oldName) ||
      isElementNameTaken(project, trimmed)
    )
      return project;
    return mutateYamlProject(project, (doc, root) => {
      const behsMap = yamlMapGet(root, "behaviours");
      if (!isMap(behsMap) || !yamlMapRenameKey(behsMap, oldName, trimmed))
        return false;
      if (!ownHas(project.plans, oldName)) {
        renameChildOutcomeGuards(project, doc, root, oldName, trimmed);
      }

      const plansMap = yamlMapGet(root, "plans");
      if (isMap(plansMap)) {
        for (const [, pVal] of yamlMapEntries(plansMap)) {
          if (!isMap(pVal)) continue;
          const statesMap = yamlMapGet(pVal, "states");
          if (!isMap(statesMap)) continue;
          for (const [, stVal] of yamlMapEntries(statesMap)) {
            if (isSeq(stVal)) {
              rewriteChildRefsInStateSeq(
                project,
                stVal,
                "behaviour",
                oldName,
                trimmed
              );
            } else if (isMap(stVal)) {
              const childrenSeq = yamlMapGet(stVal, "children");
              if (isSeq(childrenSeq)) {
                rewriteChildRefsInStateSeq(
                  project,
                  childrenSeq,
                  "behaviour",
                  oldName,
                  trimmed
                );
              }
            }
          }
        }
      }
      return true;
    });
  }

  if (kind === "task") {
    if (!project.tasks.includes(oldName) || project.tasks.includes(trimmed))
      return project;
    return mutateYamlProject(
      project,
      (doc, root) => {
        const taskRepo = yamlMapGet(root, "task_repository");
        if (!isMap(taskRepo)) return false;
        const tasksNode = yamlMapGet(taskRepo, "tasks");
        if (isSeq(tasksNode)) {
          for (const item of tasksNode.items) {
            if (isScalar(item) && scalarString(item) === oldName) {
              item.value = trimmed;
            } else if (isMap(item)) {
              yamlMapRenameKey(item, oldName, trimmed);
            }
          }
        } else if (isMap(tasksNode)) {
          yamlMapRenameKey(tasksNode, oldName, trimmed);
        } else {
          return false;
        }

        const plansMap = yamlMapGet(root, "plans");
        if (isMap(plansMap)) {
          for (const [, pVal] of yamlMapEntries(plansMap)) {
            if (!isMap(pVal)) continue;
            const epsNode = yamlMapGet(pVal, "entryPoints");
            const oldEpKeys = readAstEntryPointKeys(pVal);
            if (isSeq(epsNode)) {
              for (const epItem of epsNode.items) {
                if (!isMap(epItem)) continue;
                const rawTask = scalarString(yamlMapGet(epItem, "task"));
                if (
                  rawTask !== undefined &&
                  resolveTaskName(project, rawTask) === oldName
                ) {
                  yamlMapSet(
                    doc,
                    epItem,
                    "task",
                    rewriteNestedRef(rawTask, trimmed)
                  );
                }
              }
            }
            const newEpKeys = readAstEntryPointKeys(pVal);
            renameQuantifierScopes(
              doc,
              pVal,
              new Map(
                oldEpKeys.map((k, i) => [`ep:${k}`, `ep:${newEpKeys[i]}`])
              )
            );
          }
        }

        const rsNode = yamlMapGet(root, "roleset");
        if (isMap(rsNode)) {
          const rolesMap = yamlMapGet(rsNode, "roles");
          if (isMap(rolesMap)) {
            for (const [, rVal] of yamlMapEntries(rolesMap)) {
              if (!isMap(rVal)) continue;
              const prios = yamlMapGet(rVal, "priorities");
              if (!isMap(prios)) continue;
              for (const [rawKey, , pair] of yamlMapEntries(prios)) {
                if (resolveTaskName(project, rawKey) === oldName) {
                  const nextKey = rewriteNestedRef(rawKey, trimmed);
                  if (isScalar(pair.key)) pair.key.value = nextKey;
                  else pair.key = new Scalar(nextKey);
                }
              }
            }
          }
        }
        return true;
      },
      (layout, nextProject) => {
        for (const [pName, oldPlan] of Object.entries(project.plans)) {
          const planLayout = ownGet(layout, pName);
          const nextPlan = ownGet(nextProject.plans, pName);
          if (!planLayout || !nextPlan) continue;
          const nextEps = dict<Point2D>();
          for (let i = 0; i < oldPlan.entryPoints.length; i++) {
            const oldKey = oldPlan.entryPoints[i]!.key;
            const newKey = nextPlan.entryPoints[i]?.key;
            const pos = ownGet(planLayout.entryPoints, oldKey);
            if (pos && newKey) ownSet(nextEps, newKey, pos);
          }
          planLayout.entryPoints = nextEps;
        }
      }
    );
  }

  if (kind === "condition") {
    if (
      !ownHas(project.conditions, oldName) ||
      ownHas(project.conditions, trimmed)
    )
      return project;
    return mutateYamlProject(project, (doc, root) => {
      const condRepo = yamlMapGet(root, "condition_repository");
      if (!isMap(condRepo)) return false;
      const condsMap = yamlMapGet(condRepo, "conditions");
      if (!isMap(condsMap) || !yamlMapRenameKey(condsMap, oldName, trimmed))
        return false;

      const plansMap = yamlMapGet(root, "plans");
      if (isMap(plansMap)) {
        for (const [, pVal] of yamlMapEntries(plansMap)) {
          if (!isMap(pVal)) continue;
          rewriteConditionField(
            project,
            doc,
            yamlMapGet(pVal, "pre"),
            oldName,
            trimmed
          );
          rewriteConditionField(
            project,
            doc,
            yamlMapGet(pVal, "runtime"),
            oldName,
            trimmed
          );
          const statesMap = yamlMapGet(pVal, "states");
          if (isMap(statesMap)) {
            for (const [, stVal] of yamlMapEntries(statesMap)) {
              if (isMap(stVal)) {
                rewriteConditionField(
                  project,
                  doc,
                  yamlMapGet(stVal, "post"),
                  oldName,
                  trimmed
                );
              }
            }
          }
          const trs = readAstTransitions(pVal);
          for (const tr of trs) {
            if (
              isScalar(tr.pair.value) &&
              typeof tr.pair.value.value === "string"
            ) {
              if (
                resolveCondition(project, tr.pair.value.value)?.name === oldName
              ) {
                tr.pair.value.value = rewriteNestedRef(
                  tr.pair.value.value,
                  trimmed
                );
              }
            } else if (isMap(tr.pair.value)) {
              rewriteConditionField(
                project,
                doc,
                tr.pair.value,
                oldName,
                trimmed
              );
              rewriteConditionField(
                project,
                doc,
                yamlMapGet(tr.pair.value, "pre"),
                oldName,
                trimmed
              );
            }
          }
        }
      }

      const behsMap = yamlMapGet(root, "behaviours");
      if (isMap(behsMap)) {
        for (const [, bVal] of yamlMapEntries(behsMap)) {
          if (!isMap(bVal)) continue;
          rewriteConditionField(
            project,
            doc,
            yamlMapGet(bVal, "pre"),
            oldName,
            trimmed
          );
          rewriteConditionField(
            project,
            doc,
            yamlMapGet(bVal, "runtime"),
            oldName,
            trimmed
          );
          rewriteConditionField(
            project,
            doc,
            yamlMapGet(bVal, "post"),
            oldName,
            trimmed
          );
        }
      }
      return true;
    });
  }

  if (kind === "role") {
    if (!ownHas(project.roles, oldName) || ownHas(project.roles, trimmed))
      return project;
    return mutateYamlProject(project, (_doc, root) => {
      const rsNode = yamlMapGet(root, "roleset");
      if (!isMap(rsNode)) return false;
      const rolesMap = yamlMapGet(rsNode, "roles");
      if (!isMap(rolesMap)) return false;
      return yamlMapRenameKey(rolesMap, oldName, trimmed);
    });
  }

  return project;
}

/** True when a guard reads child results, via an expr built-in or alica_standard_library. */
function guardReadsChildOutcome(
  project: AlicaProject,
  tr: TransitionDef
): boolean {
  const def = tr.condition
    ? resolveCondition(project, tr.condition)
    : undefined;
  const expr = tr.expr ?? def?.expr ?? "";
  const name = def?.name ?? tr.condition?.replace(/^.*\//, "") ?? "";
  return (
    /\b(any_child|all_child|child)_(success|failure)\s*\(/.test(expr) ||
    /^(AnyChild|AllChild|IsChild)(Success|Failure)$/.test(name)
  );
}

/**
 * Extract a subset of states from a plan into a brand-new child plan,
 * replacing them with a single wrapper state running the new child plan.
 *
 * Rejects invalid cuts (plan name collisions, unselected parent state collisions,
 * or cuts that split a synchronisation across parent and child), moves internal
 * synchronisations cleanly, rewires parent synchronisation transition labels, and
 * forwards referenced parent blackboard keys through the wrapper's in/out mappings.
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
  const parent = ownGet(project.plans, parentPlanName);
  if (
    !parent ||
    !subName ||
    !taskName ||
    isElementNameTaken(project, subName) ||
    TERMINAL_KEY_RE.test(subName) ||
    stateNames.length === 0
  ) {
    return project;
  }

  const selected = new Set(stateNames.filter((s) => ownHas(parent.states, s)));
  if (selected.size === 0) return project;

  // The parent would lose the terminal states that let it succeed or fail.
  if (Array.from(selected).some((s) => ownGet(parent.states, s)?.terminal)) {
    return project;
  }
  // Inherited keys are not declared, so they cannot be forwarded to the subplan.
  if (parent.inheritBlackboard) return project;

  // Reject collision with an unselected parent state of the same name.
  if (ownHas(parent.states, subName) && !selected.has(subName)) {
    return project;
  }

  // Reject cuts with multiple distinct entry routes (either >1 parent entry-point
  // initial states OR >1 distinct target states entered from outside the cut by
  // entry points and/or incoming boundary transitions).
  const selectedEntryPoints = parent.entryPoints.filter((ep) =>
    selected.has(ep.state)
  );
  if (selectedEntryPoints.length > 1) {
    return project;
  }
  const entryTargets = new Set<string>(
    selectedEntryPoints.map((ep) => ep.state)
  );
  for (const tr of parent.transitions) {
    if (!selected.has(tr.from) && selected.has(tr.to)) {
      entryTargets.add(tr.to);
    }
  }
  if (entryTargets.size > 1) {
    return project;
  }

  // Classify parent transitions and validate synchronisation cuts.
  const trClass = new Map<string, "internal" | "boundary" | "external">();
  for (const tr of parent.transitions) {
    const fromIn = selected.has(tr.from);
    const toIn = selected.has(tr.to);
    if (fromIn && toIn) trClass.set(tr.id, "internal");
    else if (fromIn !== toIn) trClass.set(tr.id, "boundary");
    else trClass.set(tr.id, "external");

    // Reject outgoing boundary transitions whose guard depends on the outcome of a
    // moved state's children: re-sourced onto a wrapper around a subplan without
    // terminal states, they would silently never fire.
    if (fromIn && !toIn && guardReadsChildOutcome(project, tr)) {
      return project;
    }
  }

  const internalSyncNames = new Set<string>();
  for (const sync of Object.values(parent.synchronisations)) {
    let hasInternal = false;
    let hasParentSide = false;
    for (const trId of sync.transitionIds) {
      const cls = trClass.get(trId);
      if (cls === "internal") hasInternal = true;
      else if (cls === "boundary" || cls === "external") hasParentSide = true;
    }
    if (hasInternal && hasParentSide) {
      // Cannot split a synchronisation across parent and child plans.
      return project;
    }
    if (hasInternal && !hasParentSide) {
      internalSyncNames.add(sync.name);
    }
  }

  // Determine parent blackboard keys referenced by moved states or internal transitions.
  const referencedInKeys = new Set<string>();
  const referencedOutKeys = new Set<string>();
  for (const sName of selected) {
    const st = ownGet(parent.states, sName)!;
    for (const child of st.children) {
      for (const mapping of Object.values(child.in)) {
        if (
          mapping.kind === "key" &&
          mapping.key &&
          ownHas(parent.blackboard, mapping.key)
        ) {
          referencedInKeys.add(mapping.key);
        }
      }
      for (const parentKey of Object.keys(child.out)) {
        if (ownHas(parent.blackboard, parentKey)) {
          referencedOutKeys.add(parentKey);
        }
      }
    }
  }
  for (const tr of parent.transitions) {
    if (trClass.get(tr.id) !== "internal") continue;
    for (const mapping of Object.values(tr.in)) {
      if (
        mapping.kind === "key" &&
        mapping.key &&
        ownHas(parent.blackboard, mapping.key)
      ) {
        referencedInKeys.add(mapping.key);
      }
    }
    for (const parentKey of Object.keys(tr.out)) {
      if (ownHas(parent.blackboard, parentKey)) {
        referencedOutKeys.add(parentKey);
      }
    }
  }
  const forwardedKeys = Array.from(
    new Set([...referencedInKeys, ...referencedOutKeys])
  );

  // Choose initial state for the extracted subplan: prefer a state targeted by a parent EP
  // or incoming boundary transition, falling back to the first selected state.
  let initialState = Array.from(selected)[0]!;
  for (const ep of parent.entryPoints) {
    if (selected.has(ep.state)) {
      initialState = ep.state;
      break;
    }
  }
  if (!parent.entryPoints.some((ep) => ep.state === initialState)) {
    const incoming = parent.transitions.find(
      (tr) => !selected.has(tr.from) && selected.has(tr.to)
    );
    if (incoming) initialState = incoming.to;
  }

  let parentTrRemap = new Map<string, string>();
  let subTrRemap = new Map<string, string>();

  return mutateYamlProject(
    project,
    (doc, root) => {
      const plansMap = yamlMapGet(root, "plans");
      if (!isMap(plansMap)) return false;
      const parentMap = getPlanMap(root, parentPlanName);
      if (!parentMap) return false;
      const parentStatesMap = yamlMapGet(parentMap, "states");
      if (!isMap(parentStatesMap)) return false;

      if (resolveTaskName(project, taskName) === null) {
        ensureTaskInAst(doc, root, taskName);
      }

      const syncSnap = snapshotPlanSyncs(parentMap);
      const parentTrs = readAstTransitions(parentMap);

      // Quantifier scopes name elements of their own plan, so they cannot cross the cut.
      const crossesCut =
        readQuantifiers(parentMap).some((q) => {
          const scope = scalarString(yamlMapGet(q, "scope")) ?? "";
          return scope.startsWith("state:") && selected.has(scope.slice(6));
        }) ||
        parentTrs.some(
          (tr) =>
            selected.has(tr.from) &&
            selected.has(tr.to) &&
            readQuantifiers(tr.item).length > 0
        );
      if (crossesCut) return false;

      // Move selected state AST pairs into the new subplan's states map.
      const subStatesMap = new YAMLMap();
      const keptParentStatePairs: Pair[] = [];
      for (const item of parentStatesMap.items) {
        if (!isPair(item)) continue;
        const key = scalarString(item.key);
        if (key !== undefined && selected.has(key)) {
          subStatesMap.items.push(item);
        } else {
          keptParentStatePairs.push(item);
        }
      }
      parentStatesMap.items = keptParentStatePairs;

      // Build wrapper state in parent running subName (with forwarded in/out mappings).
      const wrapperChildren = new YAMLSeq();
      if (forwardedKeys.length === 0) {
        wrapperChildren.items.push(new Scalar(subName));
      } else {
        const opts = new YAMLMap();
        if (referencedInKeys.size > 0) {
          const inMap = new YAMLMap();
          for (const k of referencedInKeys) {
            inMap.items.push(new Pair(new Scalar(k), new Scalar(k)));
          }
          opts.items.push(new Pair(new Scalar("in"), inMap));
        }
        if (referencedOutKeys.size > 0) {
          const outMap = new YAMLMap();
          for (const k of referencedOutKeys) {
            outMap.items.push(new Pair(new Scalar(k), new Scalar(k)));
          }
          opts.items.push(new Pair(new Scalar("out"), outMap));
        }
        const childEntry = new YAMLMap();
        childEntry.items.push(new Pair(new Scalar(subName), opts));
        wrapperChildren.items.push(childEntry);
      }
      yamlMapSet(doc, parentStatesMap, subName, wrapperChildren);

      // Redirect parent entry points targeting selected states to the wrapper state.
      const parentEps = yamlMapGet(parentMap, "entryPoints");
      if (isSeq(parentEps)) {
        for (const epItem of parentEps.items) {
          if (isMap(epItem)) {
            const st = scalarString(yamlMapGet(epItem, "state"));
            if (st !== undefined && selected.has(st)) {
              yamlMapSet(doc, epItem, "state", subName);
            }
          }
        }
      }

      // Partition transitions into subplan internal transitions vs. rewired parent transitions.
      const subTrsSeq = new YAMLSeq();
      const parentTrsNode = yamlMapGet(parentMap, "transitions");
      const keptParentTrItems: unknown[] = [];
      const trEntryByItem = new WeakMap<YAMLMap, AstTransitionEntry>();
      for (const tr of parentTrs) trEntryByItem.set(tr.item, tr);

      if (isSeq(parentTrsNode)) {
        for (const item of parentTrsNode.items) {
          if (!isMap(item)) {
            keptParentTrItems.push(item);
            continue;
          }
          const entry = trEntryByItem.get(item);
          if (!entry) {
            keptParentTrItems.push(item);
            continue;
          }
          const fromIn = selected.has(entry.from);
          const toIn = selected.has(entry.to);
          if (fromIn && toIn) {
            subTrsSeq.items.push(item);
          } else {
            const nextFrom = fromIn ? subName : entry.from;
            const nextTo = toIn ? subName : entry.to;
            if (nextFrom !== entry.from || nextTo !== entry.to) {
              const nextArrow = `${nextFrom} -> ${nextTo}`;
              if (isScalar(entry.pair.key)) entry.pair.key.value = nextArrow;
              else entry.pair.key = new Scalar(nextArrow);
            }
            keptParentTrItems.push(item);
          }
        }
        parentTrsNode.items = keptParentTrItems;
      }

      // Move internal synchronisations from parent to subplan.
      const subSyncsMap = new YAMLMap();
      const parentSyncsNode = yamlMapGet(parentMap, "synchronisations");
      if (isMap(parentSyncsNode)) {
        const keptSyncPairs: Pair[] = [];
        for (const item of parentSyncsNode.items) {
          if (!isPair(item)) continue;
          const sName = scalarString(item.key);
          if (sName !== undefined && internalSyncNames.has(sName)) {
            subSyncsMap.items.push(item);
          } else {
            keptSyncPairs.push(item);
          }
        }
        parentSyncsNode.items = keptSyncPairs;
        if (parentSyncsNode.items.length === 0) {
          yamlMapDelete(parentMap, "synchronisations");
        }
      }

      // Build new subplan AST map.
      const subPlanMap = new YAMLMap();
      if (forwardedKeys.length > 0) {
        const subBbMap = new YAMLMap();
        for (const k of forwardedKeys) {
          const def = ownGet(parent.blackboard, k)!;
          if (def.default !== undefined) {
            const spec = new YAMLMap();
            spec.items.push(new Pair(new Scalar("type"), new Scalar(def.type)));
            spec.items.push(
              new Pair(new Scalar("default"), new Scalar(def.default))
            );
            subBbMap.items.push(new Pair(new Scalar(k), spec));
          } else {
            subBbMap.items.push(new Pair(new Scalar(k), new Scalar(def.type)));
          }
        }
        subPlanMap.items.push(new Pair(new Scalar("blackboard"), subBbMap));
      }

      const subEpsSeq = new YAMLSeq();
      const subEpMap = new YAMLMap();
      subEpMap.items.push(new Pair(new Scalar("task"), new Scalar(taskName)));
      subEpMap.items.push(
        new Pair(new Scalar("state"), new Scalar(initialState))
      );
      subEpsSeq.items.push(subEpMap);
      subPlanMap.items.push(new Pair(new Scalar("entryPoints"), subEpsSeq));
      subPlanMap.items.push(new Pair(new Scalar("states"), subStatesMap));
      if (subTrsSeq.items.length > 0) {
        subPlanMap.items.push(new Pair(new Scalar("transitions"), subTrsSeq));
      }
      if (subSyncsMap.items.length > 0) {
        subPlanMap.items.push(
          new Pair(new Scalar("synchronisations"), subSyncsMap)
        );
      }
      yamlMapSet(doc, plansMap, subName, subPlanMap);

      // Rewrite synchronisation transition labels in both parent and subplan using preserved transition IDs!
      parentTrRemap = rewritePlanSyncLabels(doc, parentMap, syncSnap);
      subTrRemap = rewritePlanSyncLabels(doc, subPlanMap, syncSnap);
      return true;
    },
    (layout, nextProject) => {
      const nextSub = ownGet(nextProject.plans, subName);
      const nextParent = ownGet(nextProject.plans, parentPlanName);
      const prevParentLayout = ownGet(layout, parentPlanName);

      if (nextSub) {
        const subLayout = computeAutoLayout(nextSub);
        if (prevParentLayout) {
          for (const sName of selected) {
            const oldPos = ownGet(prevParentLayout.states, sName);
            if (oldPos) ownSet(subLayout.states, sName, { ...oldPos });
          }
          if (prevParentLayout.transitions) {
            const subTrs = dict<Point2D[]>();
            for (const [oldKey, pts] of Object.entries(
              prevParentLayout.transitions
            )) {
              const mapped = subTrRemap.get(oldKey);
              if (mapped !== undefined) ownSet(subTrs, mapped, pts);
            }
            if (Object.keys(subTrs).length > 0) {
              subLayout.transitions = subTrs;
            }
          }
        }
        ownSet(layout, subName, subLayout);
      }

      if (nextParent) {
        if (prevParentLayout) {
          // Preserve hand-placed coordinates for all surviving states and entry points!
          let sumX = 0;
          let sumY = 0;
          let count = 0;
          for (const sName of selected) {
            const oldPos = ownGet(prevParentLayout.states, sName);
            if (oldPos) {
              sumX += oldPos.x;
              sumY += oldPos.y;
              count++;
            }
            ownDelete(prevParentLayout.states, sName);
          }
          const fallbackWrapper = computeAutoLayout(nextParent).states[subName];
          const wrapperPos =
            count > 0
              ? { x: Math.round(sumX / count), y: Math.round(sumY / count) }
              : fallbackWrapper ?? { x: 280, y: 100 };
          ownSet(prevParentLayout.states, subName, wrapperPos);
          remapLayoutTransitionBendPoints(prevParentLayout, parentTrRemap);
        } else {
          ownSet(layout, parentPlanName, computeAutoLayout(nextParent));
        }
      }
    }
  );
}
