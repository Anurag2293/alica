import {
  Document,
  Pair,
  Scalar,
  YAMLMap,
  YAMLSeq,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  visit,
} from "yaml";

export const ALICA_INT_MAX = 2147483647;
export const DEFAULT_SYNC_TIMEOUT = 10000;
export const DEFAULT_TALK_TIMEOUT = 30;
export const DEFAULT_ROLE_PRIORITY = 0.5;
export const DEFAULT_BEHAVIOUR_FREQUENCY = 30;

function detectIndentSeq(yamlText: string): boolean {
  const lines = yamlText.split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const line = lines[i]!;
    const keyMatch = /^([ ]*)[^#\s\-][^:\n]*:\s*(?:#.*)?$/.exec(line);
    if (!keyMatch) continue;
    const keyIndent = keyMatch[1]!.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j]!;
      if (/^\s*(?:#.*)?$/.test(next)) continue;
      const seqMatch = /^([ ]*)-(?:\s|$)/.exec(next);
      if (seqMatch) {
        return seqMatch[1]!.length > keyIndent;
      }
      break;
    }
  }
  return false;
}

export function yamlStringifyOptionsFor(sourceYaml: string) {
  return {
    lineWidth: 120,
    indentSeq: detectIndentSeq(sourceYaml),
    flowCollectionPadding: false,
  } as const;
}

/** Plain words that PyYAML, which alicaplan loads modules with, does not read as strings. */
const PYYAML_NON_STRING_RE = new RegExp(
  "^(?:" +
    [
      "yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF",
      "true|True|TRUE|false|False|FALSE|null|Null|NULL|~|=|<<",
      "[-+]?0b[0-1_]+|[-+]?0x[0-9a-fA-F_]+|[-+]?[0-9][0-9_]*",
      "[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\\.[0-9_]*)?",
      "[-+]?[0-9][0-9_]*\\.[0-9_]*(?:[eE][-+][0-9]+)?",
      "\\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?",
      "[-+]?\\.(?:inf|Inf|INF)|\\.(?:nan|NaN|NAN)",
      "[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt \\t].*)?",
    ].join("|") +
    ")$"
);

/** Serialize an edited document, quoting new strings that alicaplan would misread. */
export function stringifyYamlDoc(doc: Document, sourceYaml: string): string {
  visit(doc, {
    Scalar(_key, node) {
      if (
        typeof node.value === "string" &&
        node.value !== node.source &&
        (node.type === undefined || node.type === "PLAIN") &&
        PYYAML_NON_STRING_RE.test(node.value)
      ) {
        node.type = "QUOTE_DOUBLE";
      }
    },
  });
  return doc.toString(yamlStringifyOptionsFor(sourceYaml));
}

export const TERMINAL_KEY_RE = /^(success|failure)(?:\.([2-9]|[1-9][0-9]+))?$/;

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
  inheritBlackboard?: boolean;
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
  /** Occurrence-qualified key matching alicaplan's ep_keys (e.g. "Attack", "Attack #2"). */
  key: string;
  task: string;
  state: string;
  min: number;
  max: number;
  successRequired?: boolean;
}

export interface ChildWrapperDef {
  /** Raw reference as authored (may be qualified like "Shoot.pml#1234"). */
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
  /** Occurrence-qualified label matching alicaplan's trans_keys (e.g. "A -> B", "A -> B #2"). */
  key: string;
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
  /** Resolved transition IDs belonging to this synchronisation. */
  transitionIds: string[];
  /** Occurrence-qualified transition labels (kept in sync with transitionIds). */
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
  inheritBlackboard?: boolean;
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
  transitions?: Record<string, Point2D[]>;
  /** Internal old->new transition key renames so layout serializer preserves bend comments. */
  transitionKeyRenames?: Record<string, string>;
}

export interface AlicaProject {
  /** Preserved original YAML text backing lossless CST/AST edits. */
  sourceYaml: string;
  library?: string;
  taskRepositoryName: string;
  tasks: string[];
  conditionRepositoryName: string;
  conditions: Record<string, ConditionDef>;
  behaviours: Record<string, BehaviourDef>;
  plans: Record<string, PlanDef>;
  plantypes: Record<string, PlanTypeDef>;
  placeholders: Record<string, PlaceholderDef>;
  roleSetName: string;
  /** Priority the engine uses for a task that a role does not list. */
  defaultPriority: number;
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

export interface ParsedElementRef {
  raw: string;
  /** Bare element name without extension or #id (e.g. "Shoot" for "Shoot.pml#123"). */
  baseName: string;
  /** Optional explicit extension including dot (e.g. ".pml"). */
  ext: string | null;
  /** Optional explicit #id suffix including hash (e.g. "#9007199254740993"). */
  idSuffix: string | null;
}

// ---------------------------------------------------------------------------
// Prototype-safe record helpers (safe for __proto__, constructor, toString)
// ---------------------------------------------------------------------------

export function dict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function ownHas(
  obj: Record<string, unknown> | undefined | null,
  key: string
): boolean {
  return (
    obj !== null &&
    obj !== undefined &&
    Object.prototype.hasOwnProperty.call(obj, key)
  );
}

export function ownGet<T>(
  obj: Record<string, T> | undefined | null,
  key: string
): T | undefined {
  return ownHas(obj, key) ? obj![key] : undefined;
}

export function ownSet<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function ownDelete(obj: Record<string, unknown>, key: string): void {
  if (ownHas(obj, key)) {
    delete obj[key];
  }
}

export function dupKeys(keys: string[], sep: string): string[] {
  const counts = new Map<string, number>();
  return keys.map((key) => {
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    return next === 1 ? key : `${key}${sep}${next}`;
  });
}

export function transitionLabel(
  tr: Pick<TransitionDef, "from" | "to">
): string {
  return `${tr.from} -> ${tr.to}`;
}

const KNOWN_ELEMENT_EXTS = [".pml", ".beh", ".pty", ".plh"] as const;

export function parseElementRef(raw: string): ParsedElementRef {
  const hashIdx = raw.indexOf("#");
  const beforeHash = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const idSuffix = hashIdx === -1 ? null : raw.slice(hashIdx);
  for (const ext of KNOWN_ELEMENT_EXTS) {
    if (beforeHash.endsWith(ext)) {
      return {
        raw,
        baseName: beforeHash.slice(0, -ext.length),
        ext,
        idSuffix,
      };
    }
  }
  return { raw, baseName: beforeHash, ext: null, idSuffix };
}

export function rewriteElementRef(raw: string, newBaseName: string): string {
  const parsed = parseElementRef(raw);
  return `${newBaseName}${parsed.ext ?? ""}${parsed.idSuffix ?? ""}`;
}

export function parseNestedRef(raw: string): {
  repoPrefix: string | null;
  name: string;
  idSuffix: string | null;
} {
  const hashIdx = raw.indexOf("#");
  const beforeHash = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const idSuffix = hashIdx === -1 ? null : raw.slice(hashIdx);
  const slashIdx = beforeHash.lastIndexOf("/");
  if (slashIdx !== -1) {
    return {
      repoPrefix: beforeHash.slice(0, slashIdx),
      name: beforeHash.slice(slashIdx + 1),
      idSuffix,
    };
  }
  return { repoPrefix: null, name: beforeHash, idSuffix };
}

export function rewriteNestedRef(raw: string, newName: string): string {
  const parsed = parseNestedRef(raw);
  const prefix = parsed.repoPrefix !== null ? `${parsed.repoPrefix}/` : "";
  return `${prefix}${newName}${parsed.idSuffix ?? ""}`;
}

// ---------------------------------------------------------------------------
// YAML CST/AST helpers (preserve 64-bit ints, comments, unknown keys)
// ---------------------------------------------------------------------------

export function parseYamlDocStrict(text: string): {
  doc: Document | null;
  error: string | null;
} {
  const doc = parseDocument(text, { intAsBigInt: true, uniqueKeys: true });
  if (doc.errors.length > 0) {
    return { doc: null, error: doc.errors.map((e) => e.message).join("; ") };
  }
  return { doc, error: null };
}

export function scalarString(node: unknown): string | undefined {
  if (isScalar(node)) {
    const v = node.value;
    if (typeof v === "string") return v;
    if (
      typeof v === "number" ||
      typeof v === "bigint" ||
      typeof v === "boolean"
    ) {
      return String(v);
    }
    return undefined;
  }
  if (typeof node === "string") return node;
  if (
    typeof node === "number" ||
    typeof node === "bigint" ||
    typeof node === "boolean"
  ) {
    return String(node);
  }
  return undefined;
}

export function scalarNumber(node: unknown): number | undefined {
  if (isScalar(node)) {
    const v = node.value;
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "bigint") return Number(v);
    return undefined;
  }
  if (typeof node === "number" && Number.isFinite(node)) return node;
  return undefined;
}

export function scalarBoolean(node: unknown): boolean | undefined {
  if (isScalar(node) && typeof node.value === "boolean") return node.value;
  if (typeof node === "boolean") return node;
  return undefined;
}

export function yamlMapGet(
  map: YAMLMap | null | undefined,
  key: string
): unknown {
  if (!map) return undefined;
  for (const item of map.items) {
    if (isPair(item) && scalarString(item.key) === key) {
      return item.value;
    }
  }
  return undefined;
}

export function yamlMapHas(
  map: YAMLMap | null | undefined,
  key: string
): boolean {
  if (!map) return false;
  for (const item of map.items) {
    if (isPair(item) && scalarString(item.key) === key) {
      return true;
    }
  }
  return false;
}

export function yamlMapEntries(
  map: YAMLMap | null | undefined
): Array<[string, unknown, Pair]> {
  if (!map) return [];
  const out: Array<[string, unknown, Pair]> = [];
  for (const item of map.items) {
    if (!isPair(item)) continue;
    const k = scalarString(item.key);
    if (k !== undefined) {
      out.push([k, item.value, item]);
    }
  }
  return out;
}

export function yamlMapSet(
  doc: Document,
  map: YAMLMap,
  key: string,
  value: unknown
): void {
  const nodeVal = isNode(value) ? value : doc.createNode(value);
  for (const item of map.items) {
    if (isPair(item) && scalarString(item.key) === key) {
      if (isScalar(item.value) && isScalar(nodeVal)) {
        nodeVal.comment ??= item.value.comment;
        nodeVal.commentBefore ??= item.value.commentBefore;
      }
      item.value = nodeVal;
      return;
    }
  }
  map.items.push(new Pair(new Scalar(key), nodeVal));
}

export function yamlMapDelete(map: YAMLMap, key: string): boolean {
  const idx = map.items.findIndex(
    (item) => isPair(item) && scalarString(item.key) === key
  );
  if (idx === -1) return false;
  map.items.splice(idx, 1);
  return true;
}

export function yamlMapRenameKey(
  map: YAMLMap,
  oldKey: string,
  newKey: string
): boolean {
  for (const item of map.items) {
    if (isPair(item) && scalarString(item.key) === oldKey) {
      if (isScalar(item.key)) {
        item.key.value = newKey;
      } else {
        item.key = new Scalar(newKey);
      }
      return true;
    }
  }
  return false;
}

export function ensureYamlMap(
  doc: Document,
  parent: YAMLMap,
  key: string
): YAMLMap {
  const existing = yamlMapGet(parent, key);
  if (isMap(existing)) return existing;
  const created = new YAMLMap();
  yamlMapSet(doc, parent, key, created);
  return created;
}

export function ensureYamlSeq(
  doc: Document,
  parent: YAMLMap,
  key: string
): YAMLSeq {
  const existing = yamlMapGet(parent, key);
  if (isSeq(existing)) return existing;
  const created = new YAMLSeq();
  yamlMapSet(doc, parent, key, created);
  return created;
}

// ---------------------------------------------------------------------------
// Parsing YAML AST -> Read Model
// ---------------------------------------------------------------------------

function parseBlackboardNode(node: unknown): Record<string, BlackboardKeyDef> {
  const out = dict<BlackboardKeyDef>();
  if (!isMap(node)) return out;
  for (const [name, spec] of yamlMapEntries(node)) {
    const simpleType = scalarString(spec);
    if (simpleType !== undefined && !isMap(spec)) {
      ownSet(out, name, { name, type: simpleType });
    } else if (isMap(spec)) {
      const accessRaw = scalarString(yamlMapGet(spec, "access"));
      const access: BlackboardAccess | undefined =
        accessRaw === "input" ||
        accessRaw === "output" ||
        accessRaw === "protected"
          ? accessRaw
          : undefined;
      const defNode = yamlMapGet(spec, "default");
      const defStr =
        defNode !== undefined && (!isScalar(defNode) || defNode.value !== null)
          ? scalarString(defNode)
          : undefined;
      ownSet(out, name, {
        name,
        type: scalarString(yamlMapGet(spec, "type")) ?? "double",
        ...(access ? { access } : {}),
        ...(defStr !== undefined ? { default: defStr } : {}),
      });
    }
  }
  return out;
}

function parseInMappingNode(node: unknown): Record<string, KeyMappingValue> {
  const out = dict<KeyMappingValue>();
  if (!isMap(node)) return out;
  for (const [childKey, rhs] of yamlMapEntries(node)) {
    if (isScalar(rhs)) {
      if (typeof rhs.value === "string") {
        ownSet(out, childKey, { kind: "key", key: rhs.value });
      } else if (
        typeof rhs.value === "number" ||
        typeof rhs.value === "boolean"
      ) {
        ownSet(out, childKey, { kind: "value", value: rhs.value });
      } else if (typeof rhs.value === "bigint") {
        ownSet(out, childKey, { kind: "value", value: rhs.value.toString(10) });
      }
    } else if (isMap(rhs) && yamlMapHas(rhs, "value")) {
      const valNode = yamlMapGet(rhs, "value");
      if (isScalar(valNode)) {
        const v = valNode.value;
        ownSet(out, childKey, {
          kind: "value",
          value:
            typeof v === "string" ||
            typeof v === "number" ||
            typeof v === "boolean"
              ? v
              : typeof v === "bigint"
              ? v.toString(10)
              : String(v ?? ""),
        });
      }
    }
  }
  return out;
}

function parseOutMappingNode(node: unknown): Record<string, string> {
  const out = dict<string>();
  if (!isMap(node)) return out;
  for (const [parentKey, rhs] of yamlMapEntries(node)) {
    const childKey = scalarString(rhs);
    if (childKey !== undefined) {
      ownSet(out, parentKey, childKey);
    }
  }
  return out;
}

function parseChildListNode(node: unknown): ChildWrapperDef[] {
  if (!isSeq(node)) return [];
  const out: ChildWrapperDef[] = [];
  for (const item of node.items) {
    if (isScalar(item) && typeof item.value === "string") {
      out.push({ ref: item.value, in: dict(), out: dict() });
    } else if (isMap(item)) {
      const entries = yamlMapEntries(item);
      if (entries.length === 1) {
        const [ref, opts] = entries[0]!;
        const optMap = isMap(opts) ? opts : null;
        out.push({
          ref,
          in: parseInMappingNode(yamlMapGet(optMap, "in")),
          out: parseOutMappingNode(yamlMapGet(optMap, "out")),
        });
      }
    }
  }
  return out;
}

function parsePlanConditionNode(node: unknown): PlanConditionRef | undefined {
  if (node === undefined || node === null) return undefined;
  if (isScalar(node)) {
    if (node.value === null) return undefined;
    if (typeof node.value === "string") return { expr: node.value };
    return undefined;
  }
  if (isMap(node)) {
    const cond = scalarString(yamlMapGet(node, "condition"));
    const expr = scalarString(yamlMapGet(node, "expr"));
    const lib = scalarString(yamlMapGet(node, "library"));
    const condStr = scalarString(yamlMapGet(node, "conditionString"));
    if (!cond && expr === undefined && !lib && !condStr) return undefined;
    return {
      ...(cond ? { condition: cond } : {}),
      ...(expr !== undefined ? { expr } : {}),
      ...(lib ? { library: lib } : {}),
    };
  }
  return undefined;
}

function parseMaxCardinality(node: unknown): number {
  if (node === undefined || node === null) return ALICA_INT_MAX;
  if (isScalar(node)) {
    const v = node.value;
    if (v === null || v === undefined) return ALICA_INT_MAX;
    if (typeof v === "number") {
      return Number.isFinite(v) ? v : ALICA_INT_MAX;
    }
    if (typeof v === "bigint") {
      return Number(v);
    }
    if (typeof v === "string") {
      const low = v.trim().toLowerCase();
      if (low === "inf" || low === "infinity" || low === "unbounded") {
        return ALICA_INT_MAX;
      }
      const parsed = Number(low);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return ALICA_INT_MAX;
}

export function createEmptyProject(sourceYaml = ""): AlicaProject {
  return {
    sourceYaml,
    taskRepositoryName: "TaskRepository",
    tasks: [],
    conditionRepositoryName: "ConditionRepository",
    conditions: dict(),
    behaviours: dict(),
    plans: dict(),
    plantypes: dict(),
    placeholders: dict(),
    roleSetName: "RoleSet",
    defaultPriority: DEFAULT_ROLE_PRIORITY,
    roles: dict(),
    layout: dict(),
  };
}

export function parseAlicaYaml(
  yamlText: string,
  layoutYaml?: string
): {
  project: AlicaProject | null;
  error: string | null;
} {
  const { doc, error } = parseYamlDocStrict(yamlText);
  if (error || !doc) {
    return { project: null, error: error ?? "Failed to parse YAML." };
  }

  const project = createEmptyProject(yamlText);
  if (doc.contents === null || doc.contents === undefined) {
    if (layoutYaml) {
      const parsedLayout = parseLayoutYaml(layoutYaml);
      if (parsedLayout.layout) project.layout = parsedLayout.layout;
    }
    return { project, error: null };
  }
  if (!isMap(doc.contents)) {
    return { project: null, error: "ALICA YAML root must be a mapping." };
  }

  const root = doc.contents;
  const rootLib = scalarString(yamlMapGet(root, "library"));
  if (rootLib !== undefined) {
    project.library = rootLib;
  }

  // task_repository (supports both sequence [A, B] and mapping { A: {...}, B: {...} })
  const taskRepo = yamlMapGet(root, "task_repository");
  if (isMap(taskRepo)) {
    const repoName = scalarString(yamlMapGet(taskRepo, "name"));
    if (repoName) project.taskRepositoryName = repoName;
    const tasksNode = yamlMapGet(taskRepo, "tasks");
    if (isSeq(tasksNode)) {
      for (const item of tasksNode.items) {
        const t = scalarString(item);
        if (t !== undefined) {
          project.tasks.push(t);
        } else if (isMap(item)) {
          const entries = yamlMapEntries(item);
          if (entries.length === 1) project.tasks.push(entries[0]![0]);
        }
      }
    } else if (isMap(tasksNode)) {
      for (const [taskName] of yamlMapEntries(tasksNode)) {
        project.tasks.push(taskName);
      }
    }
  }

  // condition_repository
  const condRepo = yamlMapGet(root, "condition_repository");
  if (isMap(condRepo)) {
    const repoName = scalarString(yamlMapGet(condRepo, "name"));
    if (repoName) project.conditionRepositoryName = repoName;
    const condsNode = yamlMapGet(condRepo, "conditions");
    if (isMap(condsNode)) {
      for (const [name, spec] of yamlMapEntries(condsNode)) {
        if (isMap(spec)) {
          const expr = scalarString(yamlMapGet(spec, "expr"));
          const lib = scalarString(yamlMapGet(spec, "library"));
          ownSet(project.conditions, name, {
            name,
            ...(expr !== undefined ? { expr } : {}),
            ...(lib !== undefined ? { library: lib } : {}),
            blackboard: parseBlackboardNode(yamlMapGet(spec, "blackboard")),
          });
        } else if (isScalar(spec) && typeof spec.value === "string") {
          ownSet(project.conditions, name, {
            name,
            expr: spec.value,
            blackboard: dict<BlackboardKeyDef>(),
          });
        } else {
          ownSet(project.conditions, name, {
            name,
            blackboard: dict<BlackboardKeyDef>(),
          });
        }
      }
    }
  }

  // behaviours (default implementation is "" matching alicaplan BEHAVIOUR_DEFAULTS!)
  const behsNode = yamlMapGet(root, "behaviours");
  if (isMap(behsNode)) {
    for (const [name, spec] of yamlMapEntries(behsNode)) {
      const specMap = isMap(spec) ? spec : null;
      ownSet(project.behaviours, name, {
        name,
        library:
          scalarString(yamlMapGet(specMap, "library")) ?? project.library ?? "",
        frequency:
          scalarNumber(yamlMapGet(specMap, "frequency")) ??
          DEFAULT_BEHAVIOUR_FREQUENCY,
        implementation:
          scalarString(yamlMapGet(specMap, "implementation")) ?? "",
        blackboard: parseBlackboardNode(yamlMapGet(specMap, "blackboard")),
        ...(scalarBoolean(yamlMapGet(specMap, "inheritBlackboard"))
          ? { inheritBlackboard: true }
          : {}),
      });
    }
  }

  // plantypes (supports both sequence and mapping for plans)
  const ptsNode = yamlMapGet(root, "plantypes");
  if (isMap(ptsNode)) {
    for (const [name, spec] of yamlMapEntries(ptsNode)) {
      const specMap = isMap(spec) ? spec : null;
      const plansNode = yamlMapGet(specMap, "plans");
      const plans: string[] = [];
      if (isSeq(plansNode)) {
        for (const item of plansNode.items) {
          const p = scalarString(item);
          if (p !== undefined) {
            plans.push(p);
          } else if (isMap(item)) {
            const entries = yamlMapEntries(item);
            if (entries.length === 1) plans.push(entries[0]![0]);
          }
        }
      } else if (isMap(plansNode)) {
        for (const [planRef] of yamlMapEntries(plansNode)) {
          plans.push(planRef);
        }
      }
      ownSet(project.plantypes, name, {
        name,
        plans,
        blackboard: parseBlackboardNode(yamlMapGet(specMap, "blackboard")),
      });
    }
  }

  // placeholders
  const plhsNode = yamlMapGet(root, "placeholders");
  if (isMap(plhsNode)) {
    for (const [name, spec] of yamlMapEntries(plhsNode)) {
      const specMap = isMap(spec) ? spec : null;
      ownSet(project.placeholders, name, {
        name,
        blackboard: parseBlackboardNode(yamlMapGet(specMap, "blackboard")),
      });
    }
  }

  // plans
  const plansNode = yamlMapGet(root, "plans");
  if (isMap(plansNode)) {
    for (const [name, spec] of yamlMapEntries(plansNode)) {
      if (!isMap(spec)) continue;

      // Entry points with occurrence-qualified keys matching alicaplan ep_keys
      const rawEps: Array<Omit<EntryPointDef, "key">> = [];
      const epsNode = yamlMapGet(spec, "entryPoints");
      if (isSeq(epsNode)) {
        for (const epItem of epsNode.items) {
          if (!isMap(epItem)) continue;
          const task = scalarString(yamlMapGet(epItem, "task")) ?? "";
          const state = scalarString(yamlMapGet(epItem, "state")) ?? "";
          const min = scalarNumber(yamlMapGet(epItem, "min")) ?? 0;
          const max = parseMaxCardinality(yamlMapGet(epItem, "max"));
          const successRequired = scalarBoolean(
            yamlMapGet(epItem, "successRequired")
          );
          rawEps.push({
            task,
            state,
            min,
            max,
            ...(successRequired !== undefined ? { successRequired } : {}),
          });
        }
      }
      const epKeys = dupKeys(
        rawEps.map((e) => e.task || "ep"),
        " #"
      );
      const entryPoints: EntryPointDef[] = rawEps.map((ep, idx) => ({
        ...ep,
        key: epKeys[idx]!,
      }));

      // States (recognize success / failure keyword states like `success: null`!)
      const states = dict<StateDef>();
      const statesNode = yamlMapGet(spec, "states");
      if (isMap(statesNode)) {
        for (const [stateName, stateRaw] of yamlMapEntries(statesNode)) {
          const kwMatch = TERMINAL_KEY_RE.exec(stateName);
          const kwTerminal: TerminalKind | undefined = kwMatch
            ? (kwMatch[1] as TerminalKind)
            : undefined;

          if (isSeq(stateRaw)) {
            ownSet(states, stateName, {
              name: stateName,
              children: parseChildListNode(stateRaw),
              ...(kwTerminal ? { terminal: kwTerminal } : {}),
            });
          } else if (isMap(stateRaw)) {
            const explicitTerm = scalarString(yamlMapGet(stateRaw, "terminal"));
            const terminal: TerminalKind | undefined =
              explicitTerm === "success" || explicitTerm === "failure"
                ? explicitTerm
                : kwTerminal;
            const comment = scalarString(yamlMapGet(stateRaw, "comment"));
            ownSet(states, stateName, {
              name: stateName,
              children: parseChildListNode(yamlMapGet(stateRaw, "children")),
              ...(terminal ? { terminal } : {}),
              ...(comment !== undefined ? { comment } : {}),
            });
          } else {
            // `success: null`, `failure: null`, or empty state
            ownSet(states, stateName, {
              name: stateName,
              children: [],
              ...(kwTerminal ? { terminal: kwTerminal } : {}),
            });
          }
        }
      }

      // Transitions with occurrence-qualified keys matching alicaplan trans_keys
      const rawTransitions: Array<Omit<TransitionDef, "id" | "key">> = [];
      const trsNode = yamlMapGet(spec, "transitions");
      if (isSeq(trsNode)) {
        for (const trItem of trsNode.items) {
          if (!isMap(trItem)) continue;
          const entries = yamlMapEntries(trItem);
          if (entries.length !== 1) continue;
          const [arrow, rhs] = entries[0]!;
          const sepIdx = arrow.indexOf(" -> ");
          const altSepIdx = sepIdx === -1 ? arrow.indexOf("->") : sepIdx;
          if (altSepIdx === -1) continue;
          const sepLen = sepIdx === -1 ? 2 : 4;
          const from = arrow.slice(0, altSepIdx).trim();
          const to = arrow.slice(altSepIdx + sepLen).trim();
          if (isScalar(rhs) && typeof rhs.value === "string") {
            rawTransitions.push({
              from,
              to,
              condition: rhs.value,
              in: dict(),
              out: dict(),
            });
          } else if (isMap(rhs)) {
            const cond = scalarString(yamlMapGet(rhs, "condition"));
            const expr = scalarString(yamlMapGet(rhs, "expr"));
            const bbNode = yamlMapGet(rhs, "blackboard");
            rawTransitions.push({
              from,
              to,
              ...(cond !== undefined ? { condition: cond } : {}),
              ...(expr !== undefined ? { expr } : {}),
              in: parseInMappingNode(yamlMapGet(rhs, "in")),
              out: parseOutMappingNode(yamlMapGet(rhs, "out")),
              ...(isMap(bbNode)
                ? { blackboard: parseBlackboardNode(bbNode) }
                : {}),
            });
          }
        }
      }
      const trKeys = dupKeys(
        rawTransitions.map((t) => transitionLabel(t)),
        " #"
      );
      const trByKey = new Map<string, string>();
      const transitions: TransitionDef[] = rawTransitions.map((tr, idx) => {
        const id = `tr_${idx}`;
        const key = trKeys[idx]!;
        trByKey.set(key, id);
        return { ...tr, id, key };
      });

      // Synchronisations (defaults match alicaplan SYNC_DEFAULTS: syncTimeout=10000, talkTimeout=30)
      const synchronisations = dict<SynchronisationDef>();
      const syncsNode = yamlMapGet(spec, "synchronisations");
      if (isMap(syncsNode)) {
        for (const [sName, sRaw] of yamlMapEntries(syncsNode)) {
          const sMap = isMap(sRaw) ? sRaw : null;
          const tListNode = yamlMapGet(sMap, "transitions");
          const labels: string[] = [];
          const ids: string[] = [];
          if (isSeq(tListNode)) {
            for (const item of tListNode.items) {
              const label = scalarString(item);
              if (label !== undefined) {
                labels.push(label);
                const resolvedId = trByKey.get(label);
                if (resolvedId) ids.push(resolvedId);
              }
            }
          }
          const failOnSyncTimeout = scalarBoolean(
            yamlMapGet(sMap, "failOnSyncTimeout")
          );
          ownSet(synchronisations, sName, {
            name: sName,
            transitionIds: ids,
            transitions: labels,
            syncTimeout:
              scalarNumber(yamlMapGet(sMap, "syncTimeout")) ??
              DEFAULT_SYNC_TIMEOUT,
            talkTimeout:
              scalarNumber(yamlMapGet(sMap, "talkTimeout")) ??
              DEFAULT_TALK_TIMEOUT,
            ...(failOnSyncTimeout !== undefined ? { failOnSyncTimeout } : {}),
          });
        }
      }

      const pre = parsePlanConditionNode(yamlMapGet(spec, "pre"));
      const runtime = parsePlanConditionNode(yamlMapGet(spec, "runtime"));
      const utilityThreshold = scalarNumber(
        yamlMapGet(spec, "utilityThreshold")
      );

      ownSet(project.plans, name, {
        name,
        master: scalarBoolean(yamlMapGet(spec, "master")) === true,
        blackboard: parseBlackboardNode(yamlMapGet(spec, "blackboard")),
        ...(scalarBoolean(yamlMapGet(spec, "inheritBlackboard"))
          ? { inheritBlackboard: true }
          : {}),
        entryPoints,
        states,
        transitions,
        synchronisations,
        ...(pre ? { pre } : {}),
        ...(runtime ? { runtime } : {}),
        ...(utilityThreshold !== undefined ? { utilityThreshold } : {}),
      });
    }
  }

  // roleset
  const rsNode = yamlMapGet(root, "roleset");
  if (isMap(rsNode)) {
    const rsName = scalarString(yamlMapGet(rsNode, "name"));
    if (rsName) project.roleSetName = rsName;
    project.defaultPriority =
      scalarNumber(yamlMapGet(rsNode, "defaultPriority")) ??
      DEFAULT_ROLE_PRIORITY;
    const rolesNode = yamlMapGet(rsNode, "roles");
    if (isMap(rolesNode)) {
      for (const [roleName, roleRaw] of yamlMapEntries(rolesNode)) {
        const priorities = dict<number>();
        if (isMap(roleRaw)) {
          const priosNode = yamlMapGet(roleRaw, "priorities");
          if (isMap(priosNode)) {
            for (const [task, prioNode] of yamlMapEntries(priosNode)) {
              const prio = scalarNumber(prioNode);
              if (prio !== undefined) ownSet(priorities, task, prio);
            }
          }
        }
        ownSet(project.roles, roleName, { name: roleName, priorities });
      }
    }
  }

  if (layoutYaml) {
    const parsedLayout = parseLayoutYaml(layoutYaml);
    if (parsedLayout.layout) {
      project.layout = parsedLayout.layout;
    }
  }

  return { project, error: null };
}

export function serializeProjectToYaml(project: AlicaProject): string {
  // All D2 operations update project.sourceYaml via lossless YAML.Document AST edits.
  return project.sourceYaml;
}

// ---------------------------------------------------------------------------
// Sidecar .layout.yaml parse & serialize (compatible with alicaplan)
// ---------------------------------------------------------------------------

function parsePointPair(node: unknown): Point2D | null {
  if (!isSeq(node) || node.items.length !== 2) return null;
  const x = scalarNumber(node.items[0]);
  const y = scalarNumber(node.items[1]);
  if (x === undefined || y === undefined) return null;
  return { x, y };
}

function parsePointList(node: unknown): Point2D[] | null {
  if (!isSeq(node)) return null;
  const pts: Point2D[] = [];
  for (const item of node.items) {
    const pt = parsePointPair(item);
    if (pt) pts.push(pt);
  }
  return pts;
}

export function parseLayoutYaml(layoutYaml: string): {
  layout: Record<string, PlanLayout> | null;
  error: string | null;
} {
  const { doc, error } = parseYamlDocStrict(layoutYaml);
  if (error || !doc) return { layout: null, error };
  const out = dict<PlanLayout>();
  if (doc.contents === null || doc.contents === undefined) {
    return { layout: out, error: null };
  }
  if (!isMap(doc.contents)) {
    return { layout: null, error: "Layout YAML root must be a mapping." };
  }
  for (const [planName, planNode] of yamlMapEntries(doc.contents)) {
    if (!isMap(planNode)) continue;
    const entryPoints = dict<Point2D>();
    const states = dict<Point2D>();
    const epsNode = yamlMapGet(planNode, "entryPoints");
    if (isMap(epsNode)) {
      for (const [epKey, ptNode] of yamlMapEntries(epsNode)) {
        const pt = parsePointPair(ptNode);
        if (pt) ownSet(entryPoints, epKey, pt);
      }
    }
    const statesNode = yamlMapGet(planNode, "states");
    if (isMap(statesNode)) {
      for (const [stName, ptNode] of yamlMapEntries(statesNode)) {
        const pt = parsePointPair(ptNode);
        if (pt) ownSet(states, stName, pt);
      }
    }
    const trsNode = yamlMapGet(planNode, "transitions");
    let transitions: Record<string, Point2D[]> | undefined;
    if (isMap(trsNode)) {
      transitions = dict<Point2D[]>();
      for (const [trKey, ptsNode] of yamlMapEntries(trsNode)) {
        const pts = parsePointList(ptsNode);
        if (pts) ownSet(transitions, trKey, pts);
      }
    }
    ownSet(out, planName, {
      entryPoints,
      states,
      ...(transitions ? { transitions } : {}),
    });
  }
  return { layout: out, error: null };
}

/** Write positions, leaving the text of every point that has not moved untouched. */
function writePositions(
  doc: Document,
  planMap: YAMLMap,
  section: "entryPoints" | "states",
  points: Record<string, Point2D>
): void {
  if (Object.keys(points).length === 0 && !yamlMapHas(planMap, section)) return;
  const map = ensureYamlMap(doc, planMap, section);
  for (const [key] of yamlMapEntries(map)) {
    if (!ownHas(points, key)) yamlMapDelete(map, key);
  }
  for (const [key, pt] of Object.entries(points)) {
    const node = yamlMapGet(map, key);
    const old = parsePointPair(node);
    const x = Math.round(pt.x);
    const y = Math.round(pt.y);
    if (
      old &&
      ((old.x === pt.x && old.y === pt.y) || (old.x === x && old.y === y))
    ) {
      continue;
    }
    if (old && isSeq(node)) {
      node.items = [new Scalar(x), new Scalar(y)];
      continue;
    }
    const seq = new YAMLSeq();
    seq.flow = true;
    seq.items = [new Scalar(x), new Scalar(y)];
    yamlMapSet(doc, map, key, seq);
  }
}

export function serializeLayoutYaml(
  layout: Record<string, PlanLayout>,
  existingLayoutYaml?: string
): string {
  if (Object.keys(layout).length === 0 && !existingLayoutYaml?.trim()) {
    return "";
  }
  // Never replace a sidecar that cannot be read: its positions would be lost.
  if (existingLayoutYaml && parseLayoutYaml(existingLayoutYaml).error) {
    return existingLayoutYaml;
  }
  const doc =
    parseYamlDocStrict(existingLayoutYaml ?? "").doc ??
    new Document(new YAMLMap());
  if (!isMap(doc.contents)) {
    doc.contents = new YAMLMap();
  }
  const root = doc.contents as YAMLMap;

  for (const [planName] of yamlMapEntries(root)) {
    if (!ownHas(layout, planName)) {
      yamlMapDelete(root, planName);
    }
  }

  for (const [planName, planLayout] of Object.entries(layout)) {
    const planMap = ensureYamlMap(doc, root, planName);
    writePositions(doc, planMap, "entryPoints", planLayout.entryPoints);
    writePositions(doc, planMap, "states", planLayout.states);
    if (planLayout.transitions !== undefined) {
      if (Object.keys(planLayout.transitions).length === 0) {
        yamlMapDelete(planMap, "transitions");
      } else {
        const trMap = ensureYamlMap(doc, planMap, "transitions");
        // Apply tracked transition key renames in place first so inline comments
        // attached to bend-point entries survive state/transition renames.
        if (planLayout.transitionKeyRenames) {
          for (const [oldKey, newKey] of Object.entries(
            planLayout.transitionKeyRenames
          )) {
            if (
              oldKey !== newKey &&
              ownHas(planLayout.transitions, newKey) &&
              yamlMapGet(trMap, oldKey) !== undefined &&
              yamlMapGet(trMap, newKey) === undefined
            ) {
              yamlMapRenameKey(trMap, oldKey, newKey);
            }
          }
        }
        for (const [trKey] of yamlMapEntries(trMap)) {
          if (!ownHas(planLayout.transitions, trKey)) {
            yamlMapDelete(trMap, trKey);
          }
        }
        for (const [trKey, pts] of Object.entries(planLayout.transitions)) {
          const existingNode = yamlMapGet(trMap, trKey);
          const existingPts = parsePointList(existingNode);
          const samePts =
            existingPts !== null &&
            existingPts.length === pts.length &&
            existingPts.every(
              (p, idx) => p.x === pts[idx]!.x && p.y === pts[idx]!.y
            );
          if (samePts) continue;
          const outer = new YAMLSeq();
          outer.flow = true;
          outer.items = pts.map((pt) => {
            const pairSeq = new YAMLSeq();
            pairSeq.flow = true;
            pairSeq.items = [new Scalar(pt.x), new Scalar(pt.y)];
            return pairSeq;
          });
          yamlMapSet(doc, trMap, trKey, outer);
        }
      }
    }
  }
  return stringifyYamlDoc(doc, existingLayoutYaml ?? "");
}

// ---------------------------------------------------------------------------
// Reference resolution, hierarchy, usage index, client checker
// ---------------------------------------------------------------------------

export function resolveElementTarget(
  project: AlicaProject,
  rawRef: string
): { kind: ElementKind; name: string } {
  const { baseName, ext } = parseElementRef(rawRef);
  if (ext === ".pml") {
    return ownHas(project.plans, baseName)
      ? { kind: "plan", name: baseName }
      : { kind: "unknown", name: baseName };
  }
  if (ext === ".beh") {
    return ownHas(project.behaviours, baseName)
      ? { kind: "behaviour", name: baseName }
      : { kind: "unknown", name: baseName };
  }
  if (ext === ".pty") {
    return ownHas(project.plantypes, baseName)
      ? { kind: "plantype", name: baseName }
      : { kind: "unknown", name: baseName };
  }
  if (ext === ".plh") {
    return ownHas(project.placeholders, baseName)
      ? { kind: "placeholder", name: baseName }
      : { kind: "unknown", name: baseName };
  }
  if (ownHas(project.plans, baseName)) return { kind: "plan", name: baseName };
  if (ownHas(project.behaviours, baseName))
    return { kind: "behaviour", name: baseName };
  if (ownHas(project.plantypes, baseName))
    return { kind: "plantype", name: baseName };
  if (ownHas(project.placeholders, baseName))
    return { kind: "placeholder", name: baseName };
  return { kind: "unknown", name: baseName };
}

export function resolveElementKind(
  project: AlicaProject,
  ref: string
): ElementKind {
  return resolveElementTarget(project, ref).kind;
}

/** A blackboard that key mappings read or write. */
export interface KeyBoard {
  blackboard: Record<string, BlackboardKeyDef>;
  /** Keys come from the parent at run time, so alicaplan does not check them. */
  inheritBlackboard?: boolean;
}

/** The type of a key, `undefined` if it is missing, `null` if it cannot be checked. */
export function keyTypeOn(
  board: KeyBoard | undefined,
  key: string
): string | null | undefined {
  if (board?.inheritBlackboard) return null;
  return ownGet(board?.blackboard, key)?.type;
}

/** alicaplan's key mapping rule: only the receiving end may be std::any. */
export function keyTypesFit(
  from: string | null | undefined,
  to: string | null | undefined
): boolean {
  if (from === undefined || to === undefined) return false;
  return from === null || to === null || to === "std::any" || from === to;
}

/** Blackboard of a transition's condition, inferred from `in` for inline expressions. */
export function getTransitionBoard(
  project: AlicaProject,
  plan: PlanDef,
  tr: TransitionDef
): KeyBoard {
  if (tr.condition) {
    return resolveCondition(project, tr.condition) ?? { blackboard: dict() };
  }
  const blackboard = dict<BlackboardKeyDef>();
  if (tr.expr !== undefined) {
    for (const [name, mapping] of Object.entries(tr.in)) {
      const type =
        mapping.kind === "key"
          ? ownGet(plan.blackboard, mapping.key ?? "")?.type
          : typeof mapping.value === "boolean"
          ? "bool"
          : typeof mapping.value === "number"
          ? Number.isInteger(mapping.value)
            ? "int64"
            : "double"
          : "std::string";
      if (type !== undefined) ownSet(blackboard, name, { name, type });
    }
  }
  for (const [name, def] of Object.entries(tr.blackboard ?? {})) {
    ownSet(blackboard, name, def);
  }
  return { blackboard };
}

export function getElementBlackboards(
  project: AlicaProject,
  ref: string
): Array<KeyBoard & { name: string }> {
  const { kind, name } = resolveElementTarget(project, ref);
  if (kind === "plan") {
    const plan = ownGet(project.plans, name);
    return plan ? [plan] : [];
  }
  if (kind === "behaviour") {
    const behaviour = ownGet(project.behaviours, name);
    return behaviour ? [behaviour] : [];
  }
  if (kind === "placeholder") {
    return [
      {
        name,
        blackboard: ownGet(project.placeholders, name)?.blackboard ?? dict(),
      },
    ];
  }
  if (kind === "plantype") {
    const pt = ownGet(project.plantypes, name);
    if (!pt) return [];
    const boards: PlanDef[] = [];
    for (const candRef of pt.plans) {
      const cand = resolveElementTarget(project, candRef);
      if (cand.kind === "plan") {
        const plan = ownGet(project.plans, cand.name);
        if (plan) boards.push(plan);
      }
    }
    return boards;
  }
  return [];
}

export function getElementBlackboard(
  project: AlicaProject,
  ref: string
): Record<string, BlackboardKeyDef> {
  const { kind, name } = resolveElementTarget(project, ref);
  if (kind === "plan") return ownGet(project.plans, name)?.blackboard ?? dict();
  if (kind === "behaviour")
    return ownGet(project.behaviours, name)?.blackboard ?? dict();
  if (kind === "placeholder")
    return ownGet(project.placeholders, name)?.blackboard ?? dict();
  if (kind === "plantype") {
    const pt = ownGet(project.plantypes, name);
    const merged = dict<BlackboardKeyDef>();
    const boards = getElementBlackboards(project, ref);
    for (const { blackboard } of boards) {
      for (const [k, def] of Object.entries(blackboard)) {
        if (!ownHas(merged, k)) ownSet(merged, k, def);
      }
    }
    if (pt && Object.keys(merged).length === 0) {
      return pt.blackboard;
    }
    return merged;
  }
  return dict();
}

export function resolveCondition(
  project: AlicaProject,
  rawRef: string
): ConditionDef | undefined {
  const exact = ownGet(project.conditions, rawRef);
  if (exact) return exact;
  const parsed = parseNestedRef(rawRef);
  if (
    parsed.repoPrefix === null ||
    parsed.repoPrefix === project.conditionRepositoryName
  ) {
    return ownGet(project.conditions, parsed.name);
  }
  return undefined;
}

export function resolveTaskName(
  project: AlicaProject,
  rawRef: string
): string | null {
  if (project.tasks.includes(rawRef)) return rawRef;
  const parsed = parseNestedRef(rawRef);
  if (
    (parsed.repoPrefix === null ||
      parsed.repoPrefix === project.taskRepositoryName) &&
    project.tasks.includes(parsed.name)
  ) {
    return parsed.name;
  }
  return null;
}

export function buildUsageIndex(project: AlicaProject): UsageIndex {
  const planUseCount = dict<number>();
  const usedInSets = new Map<string, Set<string>>();

  const addUse = (key: string, where: string) => {
    let set = usedInSets.get(key);
    if (!set) {
      set = new Set();
      usedInSets.set(key, set);
    }
    set.add(where);
  };

  for (const plan of Object.values(project.plans)) {
    if (plan.master) {
      ownSet(
        planUseCount,
        plan.name,
        (ownGet(planUseCount, plan.name) ?? 0) + 1
      );
    }
    for (const ep of plan.entryPoints) {
      const taskName = resolveTaskName(project, ep.task) ?? ep.task;
      if (taskName) addUse(`task:${taskName}`, plan.name);
    }
    for (const st of Object.values(plan.states)) {
      for (const child of st.children) {
        const target = resolveElementTarget(project, child.ref);
        addUse(`element:${target.name}`, `${plan.name}.${st.name}`);
        if (target.kind === "plan") {
          ownSet(
            planUseCount,
            target.name,
            (ownGet(planUseCount, target.name) ?? 0) + 1
          );
        }
      }
    }
    for (const tr of plan.transitions) {
      if (tr.condition) {
        const cond = resolveCondition(project, tr.condition);
        addUse(
          `condition:${cond?.name ?? tr.condition}`,
          `${plan.name} (${tr.key})`
        );
      }
    }
  }

  for (const pt of Object.values(project.plantypes)) {
    for (const pRef of pt.plans) {
      const target = resolveElementTarget(project, pRef);
      addUse(`element:${target.name}`, `plantype:${pt.name}`);
      if (target.kind === "plan") {
        ownSet(
          planUseCount,
          target.name,
          (ownGet(planUseCount, target.name) ?? 0) + 1
        );
      }
    }
  }

  const usedIn = dict<string[]>();
  for (const [k, set] of usedInSets.entries()) {
    ownSet(usedIn, k, Array.from(set).sort());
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
      const plan = ownGet(project.plans, planName);
      if (plan) {
        const childPlanNames = new Set<string>();
        for (const st of Object.values(plan.states)) {
          for (const child of st.children) {
            const target = resolveElementTarget(project, child.ref);
            if (target.kind === "plan") {
              childPlanNames.add(target.name);
            } else if (target.kind === "plantype") {
              const pt = ownGet(project.plantypes, target.name);
              for (const ptPlanRef of pt?.plans ?? []) {
                const ptTarget = resolveElementTarget(project, ptPlanRef);
                if (ptTarget.kind === "plan") childPlanNames.add(ptTarget.name);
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
      usedCount: ownGet(planUseCount, planName) ?? 0,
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
    if (plan.entryPoints.length === 0) {
      findings.push({
        severity: "error",
        code: "entry-point",
        plan: plan.name,
        message: `Plan '${plan.name}' has no entry points.`,
      });
    }
    for (const ep of plan.entryPoints) {
      const initialProblem = reachable.has(ep.state)
        ? "is already the initial state of another entry point"
        : ownGet(plan.states, ep.state)?.terminal
        ? "is a terminal state, so it cannot be an initial state"
        : null;
      if (initialProblem) {
        findings.push({
          severity: "error",
          code: "entry-point",
          plan: plan.name,
          element: ep.state,
          message: `State '${ep.state}' ${initialProblem}.`,
        });
      }
      if (resolveTaskName(project, ep.task) === null) {
        findings.push({
          severity: "error",
          code: "unknown-task",
          plan: plan.name,
          element: ep.task,
          message: `Entry point references unknown task '${ep.task}'.`,
        });
      }
      if (!ownHas(plan.states, ep.state)) {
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

    const queue = Array.from(reachable);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const tr of plan.transitions) {
        if (
          tr.from === cur &&
          ownHas(plan.states, tr.to) &&
          !reachable.has(tr.to)
        ) {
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
      if (st.terminal && plan.transitions.some((tr) => tr.from === st.name)) {
        findings.push({
          severity: "error",
          code: "terminal-has-transitions",
          plan: plan.name,
          element: st.name,
          message: `Terminal state '${st.name}' cannot have outgoing transitions.`,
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
        const target = resolveElementTarget(project, child.ref);
        if (target.kind === "unknown") {
          findings.push({
            severity: "error",
            code: "unknown-child",
            plan: plan.name,
            element: st.name,
            message: `State '${st.name}' references unknown child '${child.ref}'.`,
          });
          continue;
        }
        const childBoards = getElementBlackboards(project, child.ref);
        for (const [childKey, mapping] of Object.entries(child.in)) {
          if (mapping.kind === "key" && mapping.key) {
            if (keyTypeOn(plan, mapping.key) === undefined) {
              findings.push({
                severity: "error",
                code: "unknown-parent-key",
                plan: plan.name,
                element: st.name,
                message: `Mapping '${childKey} <- ${mapping.key}' references unknown plan blackboard key '${mapping.key}'.`,
              });
            }
          }
          for (const board of childBoards) {
            const targetName = board.name;
            const targetType = keyTypeOn(board, childKey);
            if (targetType === undefined) {
              findings.push({
                severity: "error",
                code: "unknown-child-key",
                plan: plan.name,
                element: st.name,
                message: `Mapping in '${targetName}' targets unknown key '${childKey}'.`,
              });
              continue;
            }
            if (mapping.kind === "key" && mapping.key) {
              const parentType = keyTypeOn(plan, mapping.key);
              if (
                parentType !== undefined &&
                !keyTypesFit(parentType, targetType)
              ) {
                findings.push({
                  severity: "error",
                  code: "key-type-mismatch",
                  plan: plan.name,
                  element: st.name,
                  message: `Type mismatch mapping '${mapping.key}' (${parentType}) to '${targetName}.${childKey}' (${targetType}).`,
                });
              }
            }
          }
        }
        for (const [parentKey, childKey] of Object.entries(child.out)) {
          const parentType = keyTypeOn(plan, parentKey);
          if (parentType === undefined) {
            findings.push({
              severity: "error",
              code: "unknown-parent-key",
              plan: plan.name,
              element: st.name,
              message: `Output mapping '${parentKey} <- ${child.ref}.${childKey}' references unknown plan key '${parentKey}'.`,
            });
          }
          for (const board of childBoards) {
            const targetName = board.name;
            const childType = keyTypeOn(board, childKey);
            if (childType === undefined) {
              findings.push({
                severity: "error",
                code: "unknown-child-key",
                plan: plan.name,
                element: st.name,
                message: `Output mapping references unknown child key '${targetName}.${childKey}'.`,
              });
              continue;
            }
            if (
              parentType !== undefined &&
              !keyTypesFit(childType, parentType)
            ) {
              findings.push({
                severity: "error",
                code: "key-type-mismatch",
                plan: plan.name,
                element: st.name,
                message: `Type mismatch on output '${targetName}.${childKey}' (${childType}) -> '${parentKey}' (${parentType}).`,
              });
            }
          }
        }
      }
    }

    const validTrKeys = new Set(plan.transitions.map((t) => t.key));
    for (const sync of Object.values(plan.synchronisations)) {
      for (const label of sync.transitions) {
        if (!validTrKeys.has(label)) {
          findings.push({
            severity: "error",
            code: "unknown-sync-transition",
            plan: plan.name,
            element: sync.name,
            message: `Synchronisation '${sync.name}' references missing transition '${label}'.`,
          });
        }
      }
    }

    for (const tr of plan.transitions) {
      if (!ownHas(plan.states, tr.from) || !ownHas(plan.states, tr.to)) {
        findings.push({
          severity: "error",
          code: "invalid-transition",
          plan: plan.name,
          element: tr.id,
          message: `Transition '${tr.from} -> ${tr.to}' references an unknown state.`,
        });
      }
      const resolvedCond = tr.condition
        ? resolveCondition(project, tr.condition)
        : undefined;
      if (tr.condition && !resolvedCond) {
        findings.push({
          severity: "error",
          code: "unknown-condition",
          plan: plan.name,
          element: tr.id,
          message: `Transition '${tr.from} -> ${tr.to}' references unknown condition '${tr.condition}'.`,
        });
      }
      const condBoard = getTransitionBoard(project, plan, tr);
      for (const [condKey, mapping] of Object.entries(tr.in)) {
        const arrow = `${tr.from} -> ${tr.to}`;
        const report = (code: string, message: string) =>
          findings.push({
            severity: "error",
            code,
            plan: plan.name,
            element: tr.id,
            message,
          });
        const parentKey = mapping.kind === "key" ? mapping.key : undefined;
        const parentType = parentKey ? keyTypeOn(plan, parentKey) : null;
        const condType = keyTypeOn(condBoard, condKey);
        if (parentType === undefined) {
          report(
            "unknown-parent-key",
            `Transition '${arrow}' maps unknown plan key '${parentKey}'.`
          );
        } else if (condType === undefined) {
          report(
            "unknown-condition-key",
            `Transition '${arrow}' maps unknown condition key '${condKey}'.`
          );
        } else if (!keyTypesFit(parentType, condType)) {
          report(
            "key-type-mismatch",
            `Type mismatch mapping '${parentKey}' (${parentType}) into condition key '${condKey}' (${condType}).`
          );
        }
      }
    }
  }

  return findings;
}
