import { parse, stringify } from "yaml";

export type BlackboardAccess = "input" | "output" | "protected";

export interface BlackboardKeyDef {
  name: string;
  type: string;
  access?: BlackboardAccess;
  default?: string;
}

export interface KeyMappingValue {
  /** Either a parent blackboard key name or a literal value. */
  kind: "key" | "value";
  key?: string;
  value?: string | number | boolean;
}

export interface ConditionDef {
  name: string;
  expr?: string;
  library?: string;
  blackboard: Record<string, BlackboardKeyDef>;
}

export interface BehaviourDef {
  name: string;
  library: string;
  frequency: number;
  implementation: string;
  blackboard: Record<string, BlackboardKeyDef>;
}

export interface PlanTypeDef {
  name: string;
  plans: string[];
  blackboard: Record<string, BlackboardKeyDef>;
}

export interface PlaceholderDef {
  name: string;
  blackboard: Record<string, BlackboardKeyDef>;
}

export interface EntryPointDef {
  task: string;
  state: string;
  min: number;
  max: number;
  successRequired?: boolean;
}

export interface ChildWrapperDef {
  /** Reference to a plan, behaviour, plantype, or placeholder name. */
  ref: string;
  in: Record<string, KeyMappingValue>;
  out: Record<string, string>;
}

export type TerminalKind = "success" | "failure";

export interface StateDef {
  name: string;
  children: ChildWrapperDef[];
  terminal?: TerminalKind;
  comment?: string;
}

export interface TransitionDef {
  id: string;
  from: string;
  to: string;
  condition?: string;
  expr?: string;
  in: Record<string, KeyMappingValue>;
  out: Record<string, string>;
  blackboard?: Record<string, BlackboardKeyDef>;
}

export interface SynchronisationDef {
  name: string;
  transitions: string[];
  syncTimeout: number;
  talkTimeout: number;
  failOnSyncTimeout?: boolean;
}

export interface PlanConditionRef {
  condition?: string;
  expr?: string;
  library?: string;
}

export interface PlanDef {
  name: string;
  master: boolean;
  blackboard: Record<string, BlackboardKeyDef>;
  entryPoints: EntryPointDef[];
  states: Record<string, StateDef>;
  transitions: TransitionDef[];
  synchronisations: Record<string, SynchronisationDef>;
  pre?: PlanConditionRef;
  runtime?: PlanConditionRef;
  utilityThreshold?: number;
}

export interface RoleDef {
  name: string;
  priorities: Record<string, number>;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface PlanLayout {
  entryPoints: Record<string, Point2D>;
  states: Record<string, Point2D>;
}

export interface AlicaProject {
  library?: string;
  tasks: string[];
  conditions: Record<string, ConditionDef>;
  behaviours: Record<string, BehaviourDef>;
  plans: Record<string, PlanDef>;
  plantypes: Record<string, PlanTypeDef>;
  placeholders: Record<string, PlaceholderDef>;
  roleSetName: string;
  roles: Record<string, RoleDef>;
  layout: Record<string, PlanLayout>;
}

export interface DesignerFinding {
  severity: "error" | "warning";
  code: string;
  message: string;
  plan?: string;
  element?: string;
  file?: string;
  where?: string;
}

export type ElementKind =
  | "plan"
  | "behaviour"
  | "plantype"
  | "placeholder"
  | "unknown";

export interface HierarchyNode {
  planName: string;
  depth: number;
  isCycle: boolean;
  usedCount: number;
  path: string[];
  children: HierarchyNode[];
}

export interface UsageIndex {
  planUseCount: Record<string, number>;
  usedIn: Record<string, string[]>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseBlackboard(raw: unknown): Record<string, BlackboardKeyDef> {
  if (!isRecord(raw)) return {};
  const out: Record<string, BlackboardKeyDef> = {};
  for (const [name, spec] of Object.entries(raw)) {
    if (typeof spec === "string") {
      out[name] = { name, type: spec };
    } else if (isRecord(spec)) {
      const access =
        spec.access === "input" ||
        spec.access === "output" ||
        spec.access === "protected"
          ? spec.access
          : undefined;
      out[name] = {
        name,
        type: typeof spec.type === "string" ? spec.type : "double",
        ...(access ? { access } : {}),
        ...(spec.default !== undefined
          ? { default: String(spec.default) }
          : {}),
      };
    }
  }
  return out;
}

function parseInMapping(raw: unknown): Record<string, KeyMappingValue> {
  if (!isRecord(raw)) return {};
  const out: Record<string, KeyMappingValue> = {};
  for (const [childKey, rhs] of Object.entries(raw)) {
    if (typeof rhs === "string") {
      out[childKey] = { kind: "key", key: rhs };
    } else if (isRecord(rhs) && "value" in rhs) {
      const val = rhs.value;
      out[childKey] = {
        kind: "value",
        value:
          typeof val === "string" ||
          typeof val === "number" ||
          typeof val === "boolean"
            ? val
            : String(val),
      };
    } else if (typeof rhs === "number" || typeof rhs === "boolean") {
      out[childKey] = { kind: "value", value: rhs };
    }
  }
  return out;
}

function parseOutMapping(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [parentKey, childKey] of Object.entries(raw)) {
    if (typeof childKey === "string") {
      out[parentKey] = childKey;
    }
  }
  return out;
}

function parseChildList(raw: unknown): ChildWrapperDef[] {
  if (!Array.isArray(raw)) return [];
  const out: ChildWrapperDef[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      out.push({ ref: item, in: {}, out: {} });
    } else if (isRecord(item)) {
      const entries = Object.entries(item);
      if (entries.length === 1) {
        const [ref, opts] = entries[0]!;
        const optRec = isRecord(opts) ? opts : {};
        out.push({
          ref,
          in: parseInMapping(optRec.in),
          out: parseOutMapping(optRec.out),
        });
      }
    }
  }
  return out;
}

function parsePlanConditionRef(raw: unknown): PlanConditionRef | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    return { expr: raw };
  }
  if (isRecord(raw)) {
    return {
      ...(typeof raw.condition === "string"
        ? { condition: raw.condition }
        : {}),
      ...(typeof raw.expr === "string" ? { expr: raw.expr } : {}),
      ...(typeof raw.library === "string" ? { library: raw.library } : {}),
    };
  }
  return undefined;
}

export function transitionLabel(
  tr: Pick<TransitionDef, "from" | "to">
): string {
  return `${tr.from} -> ${tr.to}`;
}

export function parseAlicaYaml(yamlText: string): {
  project: AlicaProject | null;
  error: string | null;
} {
  let doc: unknown;
  try {
    doc = parse(yamlText);
  } catch (err: unknown) {
    return {
      project: null,
      error: err instanceof Error ? err.message : "Failed to parse YAML.",
    };
  }

  if (doc === null || doc === undefined) {
    return { project: createEmptyProject(), error: null };
  }
  if (!isRecord(doc)) {
    return { project: null, error: "ALICA YAML root must be a mapping." };
  }

  const project = createEmptyProject();
  if (typeof doc.library === "string") {
    project.library = doc.library;
  }

  // task_repository
  if (
    isRecord(doc.task_repository) &&
    Array.isArray(doc.task_repository.tasks)
  ) {
    project.tasks = doc.task_repository.tasks.filter(
      (t): t is string => typeof t === "string"
    );
  }

  // condition_repository
  if (
    isRecord(doc.condition_repository) &&
    isRecord(doc.condition_repository.conditions)
  ) {
    for (const [name, raw] of Object.entries(
      doc.condition_repository.conditions
    )) {
      if (isRecord(raw)) {
        project.conditions[name] = {
          name,
          ...(typeof raw.expr === "string" ? { expr: raw.expr } : {}),
          ...(typeof raw.library === "string" ? { library: raw.library } : {}),
          blackboard: parseBlackboard(raw.blackboard),
        };
      } else if (typeof raw === "string") {
        project.conditions[name] = { name, expr: raw, blackboard: {} };
      }
    }
  }

  // behaviours
  if (isRecord(doc.behaviours)) {
    for (const [name, raw] of Object.entries(doc.behaviours)) {
      if (!isRecord(raw)) continue;
      project.behaviours[name] = {
        name,
        library:
          typeof raw.library === "string" ? raw.library : project.library ?? "",
        frequency: typeof raw.frequency === "number" ? raw.frequency : 30,
        implementation:
          typeof raw.implementation === "string" ? raw.implementation : name,
        blackboard: parseBlackboard(raw.blackboard),
      };
    }
  }

  // plantypes
  if (isRecord(doc.plantypes)) {
    for (const [name, raw] of Object.entries(doc.plantypes)) {
      if (!isRecord(raw)) continue;
      project.plantypes[name] = {
        name,
        plans: Array.isArray(raw.plans)
          ? raw.plans.filter((p): p is string => typeof p === "string")
          : [],
        blackboard: parseBlackboard(raw.blackboard),
      };
    }
  }

  // placeholders
  if (isRecord(doc.placeholders)) {
    for (const [name, raw] of Object.entries(doc.placeholders)) {
      const rec = isRecord(raw) ? raw : {};
      project.placeholders[name] = {
        name,
        blackboard: parseBlackboard(rec.blackboard),
      };
    }
  }

  // plans
  if (isRecord(doc.plans)) {
    for (const [name, raw] of Object.entries(doc.plans)) {
      if (!isRecord(raw)) continue;
      const entryPoints: EntryPointDef[] = [];
      if (Array.isArray(raw.entryPoints)) {
        for (const ep of raw.entryPoints) {
          if (!isRecord(ep)) continue;
          const min = typeof ep.min === "number" ? ep.min : 0;
          const max =
            typeof ep.max === "number"
              ? ep.max
              : ep.max === "inf" || ep.max === "unbounded"
              ? 2147483647
              : 1;
          entryPoints.push({
            task: typeof ep.task === "string" ? ep.task : "",
            state: typeof ep.state === "string" ? ep.state : "",
            min,
            max,
            ...(typeof ep.successRequired === "boolean"
              ? { successRequired: ep.successRequired }
              : {}),
          });
        }
      }

      const states: Record<string, StateDef> = {};
      if (isRecord(raw.states)) {
        for (const [stateName, stateRaw] of Object.entries(raw.states)) {
          if (Array.isArray(stateRaw)) {
            states[stateName] = {
              name: stateName,
              children: parseChildList(stateRaw),
            };
          } else if (isRecord(stateRaw)) {
            const term =
              stateRaw.terminal === "success" || stateRaw.terminal === "failure"
                ? stateRaw.terminal
                : undefined;
            states[stateName] = {
              name: stateName,
              children: parseChildList(stateRaw.children),
              ...(term ? { terminal: term } : {}),
              ...(typeof stateRaw.comment === "string"
                ? { comment: stateRaw.comment }
                : {}),
            };
          } else {
            states[stateName] = { name: stateName, children: [] };
          }
        }
      }

      const transitions: TransitionDef[] = [];
      if (Array.isArray(raw.transitions)) {
        raw.transitions.forEach((trRaw, idx) => {
          if (!isRecord(trRaw)) return;
          const entries = Object.entries(trRaw);
          if (entries.length !== 1) return;
          const [arrow, rhs] = entries[0]!;
          const sepIdx = arrow.indexOf("->");
          if (sepIdx === -1) return;
          const from = arrow.slice(0, sepIdx).trim();
          const to = arrow.slice(sepIdx + 2).trim();
          if (typeof rhs === "string") {
            transitions.push({
              id: `tr_${idx}`,
              from,
              to,
              condition: rhs,
              in: {},
              out: {},
            });
          } else if (isRecord(rhs)) {
            transitions.push({
              id: `tr_${idx}`,
              from,
              to,
              ...(typeof rhs.condition === "string"
                ? { condition: rhs.condition }
                : {}),
              ...(typeof rhs.expr === "string" ? { expr: rhs.expr } : {}),
              in: parseInMapping(rhs.in),
              out: parseOutMapping(rhs.out),
              ...(rhs.blackboard
                ? { blackboard: parseBlackboard(rhs.blackboard) }
                : {}),
            });
          }
        });
      }

      const synchronisations: Record<string, SynchronisationDef> = {};
      if (isRecord(raw.synchronisations)) {
        for (const [sName, sRaw] of Object.entries(raw.synchronisations)) {
          if (!isRecord(sRaw)) continue;
          synchronisations[sName] = {
            name: sName,
            transitions: Array.isArray(sRaw.transitions)
              ? sRaw.transitions.filter(
                  (t): t is string => typeof t === "string"
                )
              : [],
            syncTimeout:
              typeof sRaw.syncTimeout === "number" ? sRaw.syncTimeout : 3000,
            talkTimeout:
              typeof sRaw.talkTimeout === "number" ? sRaw.talkTimeout : 30,
            ...(typeof sRaw.failOnSyncTimeout === "boolean"
              ? { failOnSyncTimeout: sRaw.failOnSyncTimeout }
              : {}),
          };
        }
      }

      project.plans[name] = {
        name,
        master: raw.master === true,
        blackboard: parseBlackboard(raw.blackboard),
        entryPoints,
        states,
        transitions,
        synchronisations,
        ...(parsePlanConditionRef(raw.pre)
          ? { pre: parsePlanConditionRef(raw.pre) }
          : {}),
        ...(parsePlanConditionRef(raw.runtime)
          ? { runtime: parsePlanConditionRef(raw.runtime) }
          : {}),
        ...(typeof raw.utilityThreshold === "number"
          ? { utilityThreshold: raw.utilityThreshold }
          : {}),
      };
    }
  }

  // roleset
  if (isRecord(doc.roleset)) {
    if (typeof doc.roleset.name === "string" && doc.roleset.name) {
      project.roleSetName = doc.roleset.name;
    }
    if (isRecord(doc.roleset.roles)) {
      for (const [roleName, roleRaw] of Object.entries(doc.roleset.roles)) {
        if (!isRecord(roleRaw)) continue;
        const priorities: Record<string, number> = {};
        if (isRecord(roleRaw.priorities)) {
          for (const [task, prio] of Object.entries(roleRaw.priorities)) {
            if (typeof prio === "number" && Number.isFinite(prio)) {
              priorities[task] = prio;
            }
          }
        }
        project.roles[roleName] = { name: roleName, priorities };
      }
    }
  }

  return { project, error: null };
}

export function createEmptyProject(): AlicaProject {
  return {
    tasks: [],
    conditions: {},
    behaviours: {},
    plans: {},
    plantypes: {},
    placeholders: {},
    roleSetName: "RoleSet",
    roles: {},
    layout: {},
  };
}

function serializeBlackboard(
  bb: Record<string, BlackboardKeyDef>
): Record<string, unknown> | undefined {
  const entries = Object.values(bb);
  if (entries.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of entries) {
    if (!key.access && key.default === undefined) {
      out[key.name] = key.type;
    } else {
      const obj: Record<string, unknown> = { type: key.type };
      if (key.access) obj.access = key.access;
      if (key.default !== undefined) obj.default = key.default;
      out[key.name] = obj;
    }
  }
  return out;
}

function serializeInMapping(
  map: Record<string, KeyMappingValue>
): Record<string, unknown> | undefined {
  const entries = Object.entries(map);
  if (entries.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    out[k] = v.kind === "value" ? { value: v.value } : v.key ?? "";
  }
  return out;
}

export function serializeProjectToYaml(project: AlicaProject): string {
  const root: Record<string, unknown> = {};
  if (project.library) {
    root.library = project.library;
  }
  if (project.tasks.length > 0) {
    root.task_repository = { tasks: [...project.tasks] };
  }
  const condEntries = Object.values(project.conditions);
  if (condEntries.length > 0) {
    const conditions: Record<string, unknown> = {};
    for (const c of condEntries) {
      const obj: Record<string, unknown> = {};
      const bb = serializeBlackboard(c.blackboard);
      if (bb) obj.blackboard = bb;
      if (c.expr !== undefined) obj.expr = c.expr;
      if (c.library) obj.library = c.library;
      conditions[c.name] = obj;
    }
    root.condition_repository = { conditions };
  }
  const behEntries = Object.values(project.behaviours);
  if (behEntries.length > 0) {
    const behaviours: Record<string, unknown> = {};
    for (const b of behEntries) {
      const obj: Record<string, unknown> = {
        library: b.library,
        frequency: b.frequency,
        implementation: b.implementation,
      };
      const bb = serializeBlackboard(b.blackboard);
      if (bb) obj.blackboard = bb;
      behaviours[b.name] = obj;
    }
    root.behaviours = behaviours;
  }
  const ptEntries = Object.values(project.plantypes);
  if (ptEntries.length > 0) {
    const plantypes: Record<string, unknown> = {};
    for (const pt of ptEntries) {
      const obj: Record<string, unknown> = { plans: [...pt.plans] };
      const bb = serializeBlackboard(pt.blackboard);
      if (bb) obj.blackboard = bb;
      plantypes[pt.name] = obj;
    }
    root.plantypes = plantypes;
  }
  const plhEntries = Object.values(project.placeholders);
  if (plhEntries.length > 0) {
    const placeholders: Record<string, unknown> = {};
    for (const ph of plhEntries) {
      const obj: Record<string, unknown> = {};
      const bb = serializeBlackboard(ph.blackboard);
      if (bb) obj.blackboard = bb;
      placeholders[ph.name] = obj;
    }
    root.placeholders = placeholders;
  }
  const planEntries = Object.values(project.plans);
  if (planEntries.length > 0) {
    const plans: Record<string, unknown> = {};
    for (const p of planEntries) {
      const obj: Record<string, unknown> = {};
      if (p.master) obj.master = true;
      const bb = serializeBlackboard(p.blackboard);
      if (bb) obj.blackboard = bb;
      if (p.pre) obj.pre = p.pre;
      if (p.runtime) obj.runtime = p.runtime;
      if (p.utilityThreshold !== undefined)
        obj.utilityThreshold = p.utilityThreshold;
      obj.entryPoints = p.entryPoints.map((ep) => {
        const epObj: Record<string, unknown> = {
          task: ep.task,
          state: ep.state,
        };
        if (!p.master || ep.min !== 0 || ep.max !== 1) {
          epObj.min = ep.min;
          epObj.max = ep.max;
        }
        if (ep.successRequired) epObj.successRequired = true;
        return epObj;
      });
      const statesObj: Record<string, unknown> = {};
      for (const st of Object.values(p.states)) {
        const childrenArr = st.children.map((child) => {
          const inMap = serializeInMapping(child.in);
          const hasOut = Object.keys(child.out).length > 0;
          if (!inMap && !hasOut) return child.ref;
          const opts: Record<string, unknown> = {};
          if (inMap) opts.in = inMap;
          if (hasOut) opts.out = { ...child.out };
          return { [child.ref]: opts };
        });
        if (st.terminal || st.comment) {
          const stObj: Record<string, unknown> = {};
          if (st.terminal) stObj.terminal = st.terminal;
          if (st.comment) stObj.comment = st.comment;
          if (childrenArr.length > 0) stObj.children = childrenArr;
          statesObj[st.name] = stObj;
        } else {
          statesObj[st.name] = childrenArr;
        }
      }
      obj.states = statesObj;
      if (p.transitions.length > 0) {
        obj.transitions = p.transitions.map((tr) => {
          const arrow = `${tr.from} -> ${tr.to}`;
          const inMap = serializeInMapping(tr.in);
          const hasOut = Object.keys(tr.out).length > 0;
          if (tr.condition && !tr.expr && !inMap && !hasOut && !tr.blackboard) {
            return { [arrow]: tr.condition };
          }
          const rhs: Record<string, unknown> = {};
          if (tr.condition) rhs.condition = tr.condition;
          if (tr.expr !== undefined) rhs.expr = tr.expr;
          const tbb = tr.blackboard
            ? serializeBlackboard(tr.blackboard)
            : undefined;
          if (tbb) rhs.blackboard = tbb;
          if (inMap) rhs.in = inMap;
          if (hasOut) rhs.out = { ...tr.out };
          return { [arrow]: rhs };
        });
      }
      const syncEntries = Object.values(p.synchronisations);
      if (syncEntries.length > 0) {
        const syncs: Record<string, unknown> = {};
        for (const s of syncEntries) {
          const sObj: Record<string, unknown> = {
            transitions: [...s.transitions],
            syncTimeout: s.syncTimeout,
            talkTimeout: s.talkTimeout,
          };
          if (s.failOnSyncTimeout) sObj.failOnSyncTimeout = true;
          syncs[s.name] = sObj;
        }
        obj.synchronisations = syncs;
      }
      plans[p.name] = obj;
    }
    root.plans = plans;
  }
  const roleEntries = Object.values(project.roles);
  if (roleEntries.length > 0) {
    const roles: Record<string, unknown> = {};
    for (const r of roleEntries) {
      roles[r.name] = { priorities: { ...r.priorities } };
    }
    const rsObj: Record<string, unknown> = { roles };
    if (project.roleSetName && project.roleSetName !== "RoleSet") {
      rsObj.name = project.roleSetName;
    }
    root.roleset = rsObj;
  }
  return stringify(root, { lineWidth: 120 });
}

export function resolveElementKind(
  project: AlicaProject,
  name: string
): ElementKind {
  if (Object.prototype.hasOwnProperty.call(project.plans, name)) return "plan";
  if (Object.prototype.hasOwnProperty.call(project.behaviours, name))
    return "behaviour";
  if (Object.prototype.hasOwnProperty.call(project.plantypes, name))
    return "plantype";
  if (Object.prototype.hasOwnProperty.call(project.placeholders, name))
    return "placeholder";
  return "unknown";
}

export function getElementBlackboard(
  project: AlicaProject,
  name: string
): Record<string, BlackboardKeyDef> {
  if (project.plans[name]) return project.plans[name]!.blackboard;
  if (project.behaviours[name]) return project.behaviours[name]!.blackboard;
  if (project.plantypes[name]) return project.plantypes[name]!.blackboard;
  if (project.placeholders[name]) return project.placeholders[name]!.blackboard;
  return {};
}

export function buildUsageIndex(project: AlicaProject): UsageIndex {
  const planUseCount: Record<string, number> = {};
  const usedInSets: Record<string, Set<string>> = {};

  const addUse = (key: string, where: string) => {
    if (!usedInSets[key]) usedInSets[key] = new Set();
    usedInSets[key]!.add(where);
  };

  for (const plan of Object.values(project.plans)) {
    if (plan.master) {
      planUseCount[plan.name] = (planUseCount[plan.name] ?? 0) + 1;
    }
    for (const ep of plan.entryPoints) {
      if (ep.task) addUse(`task:${ep.task}`, plan.name);
    }
    for (const st of Object.values(plan.states)) {
      for (const child of st.children) {
        addUse(`element:${child.ref}`, `${plan.name}.${st.name}`);
        if (project.plans[child.ref]) {
          planUseCount[child.ref] = (planUseCount[child.ref] ?? 0) + 1;
        }
      }
    }
    for (const tr of plan.transitions) {
      if (tr.condition) {
        addUse(
          `condition:${tr.condition}`,
          `${plan.name} (${tr.from} -> ${tr.to})`
        );
      }
    }
  }

  for (const pt of Object.values(project.plantypes)) {
    for (const pName of pt.plans) {
      addUse(`element:${pName}`, `plantype:${pt.name}`);
      if (project.plans[pName]) {
        planUseCount[pName] = (planUseCount[pName] ?? 0) + 1;
      }
    }
  }

  const usedIn: Record<string, string[]> = {};
  for (const [k, set] of Object.entries(usedInSets)) {
    usedIn[k] = Array.from(set).sort();
  }
  return { planUseCount, usedIn };
}

export function buildHierarchy(project: AlicaProject): HierarchyNode[] {
  const { planUseCount } = buildUsageIndex(project);
  const masters = Object.values(project.plans)
    .filter((p) => p.master)
    .map((p) => p.name);
  const roots =
    masters.length > 0 ? masters : Object.keys(project.plans).slice(0, 1);

  const expand = (
    planName: string,
    depth: number,
    ancestors: string[]
  ): HierarchyNode => {
    const isCycle = ancestors.includes(planName);
    const path = [...ancestors, planName];
    const children: HierarchyNode[] = [];
    if (!isCycle) {
      const plan = project.plans[planName];
      if (plan) {
        const childPlanNames = new Set<string>();
        for (const st of Object.values(plan.states)) {
          for (const child of st.children) {
            if (project.plans[child.ref]) {
              childPlanNames.add(child.ref);
            } else if (project.plantypes[child.ref]) {
              for (const ptPlan of project.plantypes[child.ref]!.plans) {
                if (project.plans[ptPlan]) childPlanNames.add(ptPlan);
              }
            }
          }
        }
        for (const childName of childPlanNames) {
          children.push(expand(childName, depth + 1, path));
        }
      }
    }
    return {
      planName,
      depth,
      isCycle,
      usedCount: planUseCount[planName] ?? 0,
      path,
      children,
    };
  };

  return roots.map((r) => expand(r, 0, []));
}

export function checkProjectClient(project: AlicaProject): DesignerFinding[] {
  const findings: DesignerFinding[] = [];
  const plans = Object.values(project.plans);
  const masters = plans.filter((p) => p.master);

  if (masters.length === 0) {
    findings.push({
      severity: "error",
      code: "missing-master-plan",
      message: "No master plan is defined (set master: true on one plan).",
    });
  }
  if (Object.keys(project.roles).length === 0) {
    findings.push({
      severity: "error",
      code: "missing-roleset",
      message: "No roles are defined in roleset.",
    });
  }

  for (const plan of plans) {
    const reachable = new Set<string>();
    for (const ep of plan.entryPoints) {
      if (!project.tasks.includes(ep.task)) {
        findings.push({
          severity: "error",
          code: "unknown-task",
          plan: plan.name,
          element: ep.task,
          message: `Entry point references unknown task '${ep.task}'.`,
        });
      }
      if (!plan.states[ep.state]) {
        findings.push({
          severity: "error",
          code: "unknown-entry-state",
          plan: plan.name,
          element: ep.state,
          message: `Entry point '${ep.task}' targets unknown state '${ep.state}'.`,
        });
      } else {
        reachable.add(ep.state);
      }
    }

    // BFS reachability from entry points
    const queue = Array.from(reachable);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const tr of plan.transitions) {
        if (tr.from === cur && plan.states[tr.to] && !reachable.has(tr.to)) {
          reachable.add(tr.to);
          queue.push(tr.to);
        }
      }
    }

    for (const st of Object.values(plan.states)) {
      if (plan.master && st.terminal) {
        findings.push({
          severity: "error",
          code: "master-terminal",
          plan: plan.name,
          element: st.name,
          message: `Master plan '${plan.name}' cannot contain terminal state '${st.name}'.`,
        });
      }
      if (st.terminal && st.children.length > 0) {
        findings.push({
          severity: "error",
          code: "terminal-has-children",
          plan: plan.name,
          element: st.name,
          message: `Terminal state '${st.name}' cannot run child plans or behaviours.`,
        });
      }
      if (!reachable.has(st.name) && plan.entryPoints.length > 0) {
        findings.push({
          severity: "warning",
          code: "unreachable-state",
          plan: plan.name,
          element: st.name,
          message: `State '${st.name}' is unreachable from any entry point.`,
        });
      }
      for (const child of st.children) {
        const kind = resolveElementKind(project, child.ref);
        if (kind === "unknown") {
          findings.push({
            severity: "error",
            code: "unknown-child",
            plan: plan.name,
            element: st.name,
            message: `State '${st.name}' references unknown child '${child.ref}'.`,
          });
          continue;
        }
        const childBb = getElementBlackboard(project, child.ref);
        for (const [childKey, mapping] of Object.entries(child.in)) {
          const targetDef = childBb[childKey];
          if (!targetDef) {
            findings.push({
              severity: "error",
              code: "unknown-child-key",
              plan: plan.name,
              element: st.name,
              message: `Mapping in '${child.ref}' targets unknown key '${childKey}'.`,
            });
            continue;
          }
          if (mapping.kind === "key" && mapping.key) {
            const parentDef = plan.blackboard[mapping.key];
            if (!parentDef) {
              findings.push({
                severity: "error",
                code: "unknown-parent-key",
                plan: plan.name,
                element: st.name,
                message: `Mapping '${childKey} <- ${mapping.key}' references unknown plan blackboard key '${mapping.key}'.`,
              });
            } else if (parentDef.type !== targetDef.type) {
              findings.push({
                severity: "error",
                code: "key-type-mismatch",
                plan: plan.name,
                element: st.name,
                message: `Type mismatch mapping '${mapping.key}' (${parentDef.type}) to '${child.ref}.${childKey}' (${targetDef.type}).`,
              });
            }
          }
        }
        for (const [parentKey, childKey] of Object.entries(child.out)) {
          const parentDef = plan.blackboard[parentKey];
          const childDef = childBb[childKey];
          if (!parentDef) {
            findings.push({
              severity: "error",
              code: "unknown-parent-key",
              plan: plan.name,
              element: st.name,
              message: `Output mapping '${parentKey} <- ${child.ref}.${childKey}' references unknown plan key '${parentKey}'.`,
            });
          }
          if (!childDef) {
            findings.push({
              severity: "error",
              code: "unknown-child-key",
              plan: plan.name,
              element: st.name,
              message: `Output mapping references unknown child key '${child.ref}.${childKey}'.`,
            });
          }
          if (parentDef && childDef && parentDef.type !== childDef.type) {
            findings.push({
              severity: "error",
              code: "key-type-mismatch",
              plan: plan.name,
              element: st.name,
              message: `Type mismatch on output '${child.ref}.${childKey}' (${childDef.type}) -> '${parentKey}' (${parentDef.type}).`,
            });
          }
        }
      }
    }

    for (const tr of plan.transitions) {
      if (!plan.states[tr.from] || !plan.states[tr.to]) {
        findings.push({
          severity: "error",
          code: "invalid-transition",
          plan: plan.name,
          element: tr.id,
          message: `Transition '${tr.from} -> ${tr.to}' references an unknown state.`,
        });
      }
      if (tr.condition && !project.conditions[tr.condition]) {
        findings.push({
          severity: "error",
          code: "unknown-condition",
          plan: plan.name,
          element: tr.id,
          message: `Transition '${tr.from} -> ${tr.to}' references unknown condition '${tr.condition}'.`,
        });
      }
      const condBb = tr.condition
        ? project.conditions[tr.condition]?.blackboard ?? {}
        : tr.blackboard ?? {};
      for (const [condKey, mapping] of Object.entries(tr.in)) {
        const condDef = condBb[condKey];
        if (!condDef) {
          findings.push({
            severity: "error",
            code: "unknown-condition-key",
            plan: plan.name,
            element: tr.id,
            message: `Transition '${tr.from} -> ${tr.to}' maps unknown condition key '${condKey}'.`,
          });
          continue;
        }
        if (mapping.kind === "key" && mapping.key) {
          const parentDef = plan.blackboard[mapping.key];
          if (!parentDef) {
            findings.push({
              severity: "error",
              code: "unknown-parent-key",
              plan: plan.name,
              element: tr.id,
              message: `Transition '${tr.from} -> ${tr.to}' maps unknown plan key '${mapping.key}'.`,
            });
          } else if (parentDef.type !== condDef.type) {
            findings.push({
              severity: "error",
              code: "key-type-mismatch",
              plan: plan.name,
              element: tr.id,
              message: `Type mismatch mapping '${mapping.key}' (${parentDef.type}) into condition key '${condKey}' (${condDef.type}).`,
            });
          }
        }
      }
    }
  }

  return findings;
}
