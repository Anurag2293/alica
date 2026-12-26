import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { DataFlowView } from "./DataFlowView.js";
import {
  ALICA_INT_MAX,
  type AlicaProject,
  type DesignerFinding,
  type HierarchyNode,
  buildHierarchy,
  buildUsageIndex,
  checkProjectClient,
  dict,
  getElementBlackboard,
  ownGet,
  ownHas,
  parseAlicaYaml,
  parseLayoutYaml,
  resolveCondition,
  resolveElementTarget,
  serializeLayoutYaml,
  serializeProjectToYaml,
} from "./model.js";
import {
  addBlackboardKey,
  addChildToState,
  addEntryPoint,
  addState,
  addTransition,
  autoArrangePlan,
  childRefFor,
  deleteBlackboardKey,
  deleteEntryPoint,
  deleteState,
  deleteTransition,
  moveEntryPointNode,
  moveStateNode,
  removeChildFromState,
  renameElementProjectWide,
  renameState,
  setChildInMapping,
  setChildOutMapping,
  updateRolePriority,
  updateTransition,
} from "./operations.js";
import {
  type CanvasSelection,
  type LiveAgentHighlight,
  PlanCanvas,
} from "./PlanCanvas.js";
import { RolesView } from "./RolesView.js";

export interface PlanDesignerProps {
  yaml: string;
  layoutYaml?: string;
  readOnly?: boolean;
  externalFindings?: DesignerFinding[];
  liveAgents?: LiveAgentHighlight[];
  onChangeYaml?: (nextYaml: string) => void;
  onChangeLayoutYaml?: (nextLayoutYaml: string) => void;
}

type DesignerTab = "canvas" | "dataflow" | "roles" | "yaml";

interface HistoryEntry {
  yaml: string;
  layoutYaml: string;
}

const MAX_HISTORY = 50;

export function PlanDesigner({
  yaml,
  layoutYaml,
  readOnly = false,
  externalFindings = [],
  liveAgents = [],
  onChangeYaml,
  onChangeLayoutYaml,
}: PlanDesignerProps) {
  const initialLayoutText = layoutYaml ?? "";
  const initialParsed = useMemo(
    () => parseAlicaYaml(yaml, initialLayoutText),
    [yaml, initialLayoutText]
  );
  const [project, setProject] = useState<AlicaProject | null>(
    initialParsed.project
  );
  const [parseError, setParseError] = useState<string | null>(
    initialParsed.error
  );
  const [rawYaml, setRawYaml] = useState<string>(yaml);
  const [rawLayoutYaml, setRawLayoutYaml] = useState<string>(initialLayoutText);
  const [undoStack, setUndoStack] = useState<HistoryEntry[]>([]);
  const [redoStack, setRedoStack] = useState<HistoryEntry[]>([]);
  const [reloadToken, setReloadToken] = useState(0);

  const lastPropYamlRef = useRef<string>(yaml);
  const lastPropLayoutRef = useRef<string | undefined>(layoutYaml);
  const rawYamlRef = useRef<string>(yaml);
  rawYamlRef.current = rawYaml;
  const rawLayoutYamlRef = useRef<string>(initialLayoutText);
  rawLayoutYamlRef.current = rawLayoutYaml;
  const projectRef = useRef<AlicaProject | null>(project);
  projectRef.current = project;
  const dragStartRef = useRef<
    (HistoryEntry & { layout: AlicaProject["layout"] | undefined }) | null
  >(null);

  // Sync external `yaml` and/or `layoutYaml` prop updates atomically in one effect
  // so reloading both props in the same render never restores the previous source.
  useEffect(() => {
    const propYamlChanged = yaml !== lastPropYamlRef.current;
    const propLayoutChanged = layoutYaml !== lastPropLayoutRef.current;
    lastPropYamlRef.current = yaml;
    lastPropLayoutRef.current = layoutYaml;

    const nextYamlDiffers = propYamlChanged && yaml !== rawYamlRef.current;
    const nextLayoutText = layoutYaml ?? "";
    const nextLayoutDiffers =
      propLayoutChanged && nextLayoutText !== rawLayoutYamlRef.current;

    if (!nextYamlDiffers && !nextLayoutDiffers) return;

    // Cancel any in-flight drag snapshot and active canvas gesture so moving or
    // releasing the pointer after an external reload can never mutate or revert
    // the newly loaded module.
    dragStartRef.current = null;
    setReloadToken((n) => n + 1);
    // The history belongs to the previous source, even if the new one has errors.
    setUndoStack([]);
    setRedoStack([]);

    if (nextYamlDiffers) {
      const effectiveLayoutText = nextLayoutDiffers
        ? nextLayoutText
        : rawLayoutYamlRef.current;
      const parsed = parseAlicaYaml(yaml, effectiveLayoutText || undefined);
      setRawYaml(yaml);
      rawYamlRef.current = yaml;
      if (nextLayoutDiffers) {
        setRawLayoutYaml(nextLayoutText);
        rawLayoutYamlRef.current = nextLayoutText;
      }
      setParseError(parsed.error);
      if (parsed.project) {
        const nextProj = parsed.project;
        setProject((prev) => {
          if (!effectiveLayoutText && !nextLayoutDiffers && prev) {
            nextProj.layout = prev.layout;
          }
          projectRef.current = nextProj;
          return nextProj;
        });
      }
    } else if (nextLayoutDiffers) {
      setRawLayoutYaml(nextLayoutText);
      rawLayoutYamlRef.current = nextLayoutText;
      const parsed = parseLayoutYaml(nextLayoutText);
      if (parsed.layout) {
        const nextLayout = parsed.layout;
        setProject((prev) => {
          if (!prev) return prev;
          const updated = { ...prev, layout: nextLayout };
          projectRef.current = updated;
          return updated;
        });
      }
    }
  }, [yaml, layoutYaml]);

  const [tab, setTab] = useState<DesignerTab>("canvas");
  const [breadcrumb, setBreadcrumb] = useState<string[]>([]);
  const [selection, setSelection] = useState<CanvasSelection | null>(null);
  const [snapToGrid, setSnapToGrid] = useState(true);
  const [lockLayout, setLockLayout] = useState(false);

  // Inspector / quick-add form state
  const [newStateName, setNewStateName] = useState("");
  const [newTrTo, setNewTrTo] = useState("");
  const [newTrCond, setNewTrCond] = useState("");
  const [newEpTask, setNewEpTask] = useState("");
  const [newEpState, setNewEpState] = useState("");
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyType, setNewKeyType] = useState("double");
  const [renameDraft, setRenameDraft] = useState("");

  const canMutateGraph = !readOnly && parseError === null;

  const hierarchy = useMemo(
    () => (project ? buildHierarchy(project) : []),
    [project]
  );
  const usage = useMemo(
    () =>
      project
        ? buildUsageIndex(project)
        : { planUseCount: dict<number>(), usedIn: dict<string[]>() },
    [project]
  );

  const defaultPlanName = useMemo(() => {
    if (!project) return "";
    const master = Object.values(project.plans).find((p) => p.master);
    return master?.name ?? Object.keys(project.plans)[0] ?? "";
  }, [project]);

  const activePlanName = useMemo(() => {
    if (!project) return "";
    const top = breadcrumb[breadcrumb.length - 1];
    if (top && ownHas(project.plans, top)) return top;
    return defaultPlanName;
  }, [project, breadcrumb, defaultPlanName]);

  const activePlan = ownGet(project?.plans, activePlanName) ?? null;

  const layoutError = useMemo(
    () => (rawLayoutYaml ? parseLayoutYaml(rawLayoutYaml).error : null),
    [rawLayoutYaml]
  );
  const clientFindings = useMemo(
    () => (project ? checkProjectClient(project) : []),
    [project]
  );
  const allFindings = useMemo(() => {
    const list: DesignerFinding[] = [];
    if (parseError) {
      list.push({ severity: "error", code: "yaml-parse", message: parseError });
    }
    if (layoutError) {
      list.push({
        severity: "error",
        code: "layout-parse",
        message: `The layout file cannot be read, so positions are locked and the file is left as it is: ${layoutError}`,
      });
    }
    list.push(...clientFindings, ...externalFindings);
    return list;
  }, [parseError, layoutError, clientFindings, externalFindings]);

  const restoreHistoryEntry = useCallback(
    (entry: HistoryEntry) => {
      const prevYaml = rawYamlRef.current;
      const prevLayout = rawLayoutYamlRef.current;
      setRawYaml(entry.yaml);
      setRawLayoutYaml(entry.layoutYaml);
      const parsed = parseAlicaYaml(entry.yaml, entry.layoutYaml || undefined);
      setParseError(parsed.error);
      if (parsed.project) {
        setProject(parsed.project);
      }
      if (entry.yaml !== prevYaml) {
        onChangeYaml?.(entry.yaml);
      }
      if (entry.layoutYaml !== prevLayout) {
        onChangeLayoutYaml?.(entry.layoutYaml);
      }
    },
    [onChangeYaml, onChangeLayoutYaml]
  );

  const commitProject = useCallback(
    (next: AlicaProject, recordUndo = true) => {
      if (!canMutateGraph || !project || next === project) return;
      const currentEntry: HistoryEntry = {
        yaml: rawYamlRef.current,
        layoutYaml: rawLayoutYamlRef.current,
      };
      const nextYaml = serializeProjectToYaml(next);
      const layoutChanged =
        Object.keys(next.layout).length > 0 || currentEntry.layoutYaml !== "";
      const nextLayoutYaml = layoutChanged
        ? serializeLayoutYaml(next.layout, currentEntry.layoutYaml || undefined)
        : currentEntry.layoutYaml;

      if (
        nextYaml === currentEntry.yaml &&
        nextLayoutYaml === currentEntry.layoutYaml
      ) {
        setProject(next);
        return;
      }

      if (recordUndo) {
        setUndoStack((prev) => [
          ...prev.slice(-(MAX_HISTORY - 1)),
          currentEntry,
        ]);
        setRedoStack([]);
      }
      setProject(next);
      setRawYaml(nextYaml);
      setRawLayoutYaml(nextLayoutYaml);
      setParseError(null);
      if (nextYaml !== currentEntry.yaml) {
        onChangeYaml?.(nextYaml);
      }
      if (nextLayoutYaml !== currentEntry.layoutYaml) {
        onChangeLayoutYaml?.(nextLayoutYaml);
      }
    },
    [project, canMutateGraph, onChangeYaml, onChangeLayoutYaml]
  );

  const commitLayout = useCallback(
    (next: AlicaProject) => {
      if (!canMutateGraph || !project || next === project) return;
      const currentEntry: HistoryEntry = {
        yaml: rawYamlRef.current,
        layoutYaml: rawLayoutYamlRef.current,
      };
      const nextLayoutYaml = serializeLayoutYaml(
        next.layout,
        currentEntry.layoutYaml || undefined
      );
      if (nextLayoutYaml === currentEntry.layoutYaml) {
        setProject(next);
        return;
      }
      setUndoStack((prev) => [...prev.slice(-(MAX_HISTORY - 1)), currentEntry]);
      setRedoStack([]);
      setProject(next);
      setRawLayoutYaml(nextLayoutYaml);
      onChangeLayoutYaml?.(nextLayoutYaml);
    },
    [project, canMutateGraph, onChangeLayoutYaml]
  );

  const handleDragStart = useCallback(() => {
    if (!canMutateGraph) return;
    dragStartRef.current = {
      yaml: rawYamlRef.current,
      layoutYaml: rawLayoutYamlRef.current,
      layout: projectRef.current?.layout,
    };
  }, [canMutateGraph]);

  const handleDragEnd = useCallback(() => {
    const start = dragStartRef.current;
    dragStartRef.current = null;
    if (!start || !canMutateGraph || !projectRef.current) return;
    if (projectRef.current.layout === start.layout) return;
    const nextLayoutYaml = serializeLayoutYaml(
      projectRef.current.layout,
      start.layoutYaml || undefined
    );
    if (nextLayoutYaml === start.layoutYaml) return;
    setUndoStack((prev) => [
      ...prev.slice(-(MAX_HISTORY - 1)),
      { yaml: start.yaml, layoutYaml: start.layoutYaml },
    ]);
    setRedoStack([]);
    setRawLayoutYaml(nextLayoutYaml);
    onChangeLayoutYaml?.(nextLayoutYaml);
  }, [canMutateGraph, onChangeLayoutYaml]);

  const handleUndo = useCallback(() => {
    if (readOnly || undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1]!;
    const current: HistoryEntry = {
      yaml: rawYamlRef.current,
      layoutYaml: rawLayoutYamlRef.current,
    };
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, current]);
    restoreHistoryEntry(previous);
  }, [readOnly, undoStack, restoreHistoryEntry]);

  const handleRedo = useCallback(() => {
    if (readOnly || redoStack.length === 0) return;
    const restored = redoStack[redoStack.length - 1]!;
    const current: HistoryEntry = {
      yaml: rawYamlRef.current,
      layoutYaml: rawLayoutYamlRef.current,
    };
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, current]);
    restoreHistoryEntry(restored);
  }, [readOnly, redoStack, restoreHistoryEntry]);

  const openPlan = useCallback(
    (planName: string, resetPath?: string[]) => {
      if (!project || !ownHas(project.plans, planName)) return;
      setBreadcrumb((prev) => {
        if (resetPath) return resetPath;
        const existingIdx = prev.indexOf(planName);
        if (existingIdx !== -1) return prev.slice(0, existingIdx + 1);
        const base =
          prev.length > 0 ? prev : activePlanName ? [activePlanName] : [];
        return [...base, planName];
      });
      setSelection({ kind: "plan", planName });
    },
    [project, activePlanName]
  );

  const handleRawYamlChange = useCallback(
    (nextText: string) => {
      if (readOnly) return;
      const currentEntry: HistoryEntry = {
        yaml: rawYamlRef.current,
        layoutYaml: rawLayoutYamlRef.current,
      };
      if (nextText !== currentEntry.yaml) {
        setUndoStack((prev) => [
          ...prev.slice(-(MAX_HISTORY - 1)),
          currentEntry,
        ]);
        setRedoStack([]);
      }
      setRawYaml(nextText);
      onChangeYaml?.(nextText);
      const parsed = parseAlicaYaml(
        nextText,
        currentEntry.layoutYaml || undefined
      );
      setParseError(parsed.error);
      if (parsed.project) {
        if (!currentEntry.layoutYaml && projectRef.current) {
          parsed.project.layout = projectRef.current.layout;
        }
        setProject(parsed.project);
      }
    },
    [readOnly, onChangeYaml]
  );

  const renderHierarchyNode = (node: HierarchyNode) => {
    const isActive = node.planName === activePlanName;
    return (
      <li key={node.path.join("/")}>
        <button
          type="button"
          className={`pd-tree-btn${isActive ? " active" : ""}`}
          style={{ paddingLeft: `${0.5 + node.depth * 0.85}rem` }}
          onClick={() => openPlan(node.planName, node.path)}
        >
          <span className="pd-dot pd-dot-plan" />
          <span>{node.planName}</span>
          {node.usedCount > 1 ? (
            <span className="pd-count-badge">×{node.usedCount}</span>
          ) : null}
          {node.isCycle ? <span className="pd-warn-badge">cycle</span> : null}
        </button>
        {node.children.length > 0 ? (
          <ul className="pd-tree-list">
            {node.children.map((child) => renderHierarchyNode(child))}
          </ul>
        ) : null}
      </li>
    );
  };

  const selectedState =
    activePlan &&
    selection?.kind === "state" &&
    selection.planName === activePlan.name
      ? ownGet(activePlan.states, selection.stateName) ?? null
      : null;

  const selectedChild =
    activePlan &&
    selection?.kind === "child" &&
    selection.planName === activePlan.name
      ? ownGet(activePlan.states, selection.stateName)?.children[
          selection.childIndex
        ] ?? null
      : null;

  const selectedTransition =
    activePlan &&
    selection?.kind === "transition" &&
    selection.planName === activePlan.name
      ? activePlan.transitions.find((t) => t.id === selection.transitionId) ??
        null
      : null;

  const selectedEntryPoint =
    activePlan &&
    selection?.kind === "entryPoint" &&
    selection.planName === activePlan.name
      ? activePlan.entryPoints[selection.index] ?? null
      : null;

  // A state can start one entry point at most, and a terminal state none.
  const initialStateChoices = Object.values(activePlan?.states ?? {})
    .filter(
      (st) =>
        !st.terminal &&
        !activePlan?.entryPoints.some((ep) => ep.state === st.name)
    )
    .map((st) => st.name);

  const crumbs =
    breadcrumb.length > 0 ? breadcrumb : activePlanName ? [activePlanName] : [];

  const selectedChildTarget =
    project && selectedChild
      ? resolveElementTarget(project, selectedChild.ref)
      : null;
  const selectedTransitionCond =
    project && selectedTransition?.condition
      ? resolveCondition(project, selectedTransition.condition)
      : undefined;

  return (
    <div className="pd-root">
      {/* Top toolbar */}
      <div className="pd-toolbar">
        <div className="pd-breadcrumb" aria-label="Plan breadcrumb">
          {crumbs.map((name, idx) => (
            <span key={`${name}-${idx}`} className="pd-crumb-item">
              {idx > 0 ? <span className="pd-crumb-sep">/</span> : null}
              <button
                type="button"
                className={`pd-crumb-btn${
                  idx === crumbs.length - 1 ? " active" : ""
                }`}
                onClick={() => openPlan(name, crumbs.slice(0, idx + 1))}
              >
                {name}
              </button>
            </span>
          ))}
        </div>

        <div className="pd-tabs" role="tablist">
          {(["canvas", "dataflow", "roles", "yaml"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              className={`pd-tab-btn${tab === t ? " active" : ""}`}
              onClick={() => setTab(t)}
            >
              {t === "canvas"
                ? "Canvas"
                : t === "dataflow"
                ? "Data flow"
                : t === "roles"
                ? "Roles"
                : "YAML"}
            </button>
          ))}
        </div>

        <div className="pd-toolbar-actions">
          {!readOnly ? (
            <>
              <button
                type="button"
                className="pd-btn"
                onClick={handleUndo}
                disabled={undoStack.length === 0}
              >
                Undo
              </button>
              <button
                type="button"
                className="pd-btn"
                onClick={handleRedo}
                disabled={redoStack.length === 0}
              >
                Redo
              </button>
            </>
          ) : null}
          {tab === "canvas" && activePlan && project && !readOnly ? (
            <>
              <button
                type="button"
                className="pd-btn"
                disabled={!canMutateGraph || layoutError !== null}
                onClick={() =>
                  commitLayout(autoArrangePlan(project, activePlan.name))
                }
              >
                Auto-arrange
              </button>
              <label className="pd-checkbox">
                <input
                  type="checkbox"
                  checked={snapToGrid}
                  onChange={(e) => setSnapToGrid(e.target.checked)}
                />
                Snap
              </label>
              <label className="pd-checkbox">
                <input
                  type="checkbox"
                  checked={lockLayout}
                  onChange={(e) => setLockLayout(e.target.checked)}
                />
                Lock
              </label>
            </>
          ) : null}
        </div>
      </div>

      {parseError && tab !== "yaml" ? (
        <div className="pd-parse-banner" role="alert">
          Visual editing paused while YAML has a parse error ({parseError}). Fix
          it in the YAML tab{undoStack.length > 0 ? " or click Undo" : ""}.
        </div>
      ) : null}

      {/* Main 3-pane body */}
      <div className="pd-workspace">
        {/* Left pane: Hierarchy + Library */}
        <aside className="pd-sidebar">
          <div className="pd-section">
            <h3>Hierarchy</h3>
            {hierarchy.length === 0 ? (
              <p className="pd-muted pd-small">No plans defined.</p>
            ) : (
              <ul className="pd-tree-list">
                {hierarchy.map((root) => renderHierarchyNode(root))}
              </ul>
            )}
          </div>

          {project ? (
            <div className="pd-section">
              <h3>Library</h3>
              <div className="pd-lib-group">
                <div className="pd-lib-label">
                  Behaviours ({Object.keys(project.behaviours).length})
                </div>
                <ul className="pd-lib-list">
                  {Object.keys(project.behaviours).map((bName) => {
                    const uses =
                      ownGet(usage.usedIn, `element:${bName}`)?.length ?? 0;
                    return (
                      <li key={bName} className="pd-lib-item">
                        <span className="pd-dot pd-dot-behaviour" />
                        <span className="pd-lib-name" title={bName}>
                          {bName}
                        </span>
                        <span className="pd-count-badge">{uses}</span>
                        {canMutateGraph &&
                        selectedState &&
                        !selectedState.terminal &&
                        activePlan ? (
                          <button
                            type="button"
                            className="pd-mini-btn"
                            title={`Add ${bName} to ${selectedState.name}`}
                            onClick={() =>
                              commitProject(
                                addChildToState(
                                  project,
                                  activePlan.name,
                                  selectedState.name,
                                  childRefFor(project, "behaviour", bName)
                                )
                              )
                            }
                          >
                            +
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>

              <div className="pd-lib-group">
                <div className="pd-lib-label">
                  Plans ({Object.keys(project.plans).length})
                </div>
                <ul className="pd-lib-list">
                  {Object.keys(project.plans).map((pName) => (
                    <li key={pName} className="pd-lib-item">
                      <span className="pd-dot pd-dot-plan" />
                      <button
                        type="button"
                        className="pd-link-btn pd-lib-name"
                        onClick={() => openPlan(pName)}
                      >
                        {pName}
                      </button>
                      {canMutateGraph &&
                      selectedState &&
                      !selectedState.terminal &&
                      activePlan &&
                      pName !== activePlan.name ? (
                        <button
                          type="button"
                          className="pd-mini-btn"
                          title={`Add ${pName} to ${selectedState.name}`}
                          onClick={() =>
                            commitProject(
                              addChildToState(
                                project,
                                activePlan.name,
                                selectedState.name,
                                childRefFor(project, "plan", pName)
                              )
                            )
                          }
                        >
                          +
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>

              <div className="pd-lib-group">
                <div className="pd-lib-label">
                  Conditions ({Object.keys(project.conditions).length})
                </div>
                <ul className="pd-lib-list">
                  {Object.keys(project.conditions).map((cName) => (
                    <li key={cName} className="pd-lib-item">
                      <span className="pd-dot pd-dot-cond" />
                      <span className="pd-lib-name">{cName}</span>
                      <span className="pd-count-badge">
                        {ownGet(usage.usedIn, `condition:${cName}`)?.length ??
                          0}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}
        </aside>

        {/* Center pane */}
        <div className="pd-center">
          {tab === "yaml" ? (
            <textarea
              className="pd-yaml-textarea"
              value={rawYaml}
              readOnly={readOnly}
              spellCheck={false}
              aria-label="ALICA YAML source"
              onChange={(e) => handleRawYamlChange(e.target.value)}
            />
          ) : !project || !activePlan ? (
            <div className="pd-empty">
              {parseError ? (
                <p className="pd-error-text">YAML parse error: {parseError}</p>
              ) : (
                <p className="pd-muted">No plan available to display.</p>
              )}
            </div>
          ) : tab === "canvas" ? (
            <PlanCanvas
              project={project}
              plan={activePlan}
              selection={selection}
              readOnly={!canMutateGraph}
              snapToGrid={snapToGrid}
              lockLayout={lockLayout || layoutError !== null}
              liveAgents={liveAgents}
              onSelect={setSelection}
              onOpenPlan={(name) => openPlan(name)}
              onDragStart={handleDragStart}
              onDragEnd={handleDragEnd}
              resetInteractionKey={reloadToken}
              onMoveState={(stateName, pos) =>
                setProject((prev) => {
                  const next = prev
                    ? moveStateNode(prev, activePlan.name, stateName, pos)
                    : prev;
                  projectRef.current = next;
                  return next;
                })
              }
              onMoveEntryPoint={(epKey, pos) =>
                setProject((prev) => {
                  const next = prev
                    ? moveEntryPointNode(prev, activePlan.name, epKey, pos)
                    : prev;
                  projectRef.current = next;
                  return next;
                })
              }
            />
          ) : tab === "dataflow" ? (
            <DataFlowView
              project={project}
              planName={activePlan.name}
              onOpenPlan={(name) => {
                openPlan(name);
                setTab("canvas");
              }}
            />
          ) : (
            <RolesView
              project={project}
              currentPlanName={activePlan.name}
              readOnly={!canMutateGraph}
              onUpdatePriority={(roleName, taskName, prio) =>
                commitProject(
                  updateRolePriority(project, roleName, taskName, prio)
                )
              }
            />
          )}
        </div>

        {/* Right pane: Contextual Inspector */}
        <aside className="pd-inspector">
          <h3>Inspector</h3>
          {!project || !activePlan ? (
            <p className="pd-muted pd-small">
              Select a plan element to inspect.
            </p>
          ) : selectedState ? (
            <div className="pd-insp-body">
              <div className="pd-insp-title">State: {selectedState.name}</div>
              {selectedState.terminal ? (
                <div className="pd-type-badge">
                  terminal: {selectedState.terminal}
                </div>
              ) : null}

              {canMutateGraph ? (
                <div className="pd-insp-group">
                  <label className="pd-small">Rename state</label>
                  <div className="pd-row">
                    <input
                      type="text"
                      value={renameDraft}
                      placeholder={selectedState.name}
                      onChange={(e) => setRenameDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="pd-btn"
                      onClick={() => {
                        if (!renameDraft.trim()) return;
                        const nextName = renameDraft.trim();
                        const updated = renameState(
                          project,
                          activePlan.name,
                          selectedState.name,
                          nextName
                        );
                        if (updated !== project) {
                          commitProject(updated);
                          setSelection({
                            kind: "state",
                            planName: activePlan.name,
                            stateName: nextName,
                          });
                        }
                        setRenameDraft("");
                      }}
                    >
                      Rename
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="pd-insp-group">
                <div className="pd-lib-label">
                  Children ({selectedState.children.length})
                </div>
                {selectedState.children.length === 0 ? (
                  <p className="pd-muted pd-small">No children assigned.</p>
                ) : (
                  <ul className="pd-lib-list">
                    {selectedState.children.map((c, idx) => (
                      <li key={idx} className="pd-lib-item">
                        <button
                          type="button"
                          className="pd-link-btn pd-lib-name"
                          onClick={() =>
                            setSelection({
                              kind: "child",
                              planName: activePlan.name,
                              stateName: selectedState.name,
                              childIndex: idx,
                            })
                          }
                        >
                          {c.ref}
                        </button>
                        {canMutateGraph ? (
                          <button
                            type="button"
                            className="pd-mini-btn"
                            onClick={() =>
                              commitProject(
                                removeChildFromState(
                                  project,
                                  activePlan.name,
                                  selectedState.name,
                                  idx
                                )
                              )
                            }
                          >
                            ×
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {canMutateGraph && !selectedState.terminal ? (
                <div className="pd-insp-group">
                  <div className="pd-lib-label">
                    Add transition from {selectedState.name}
                  </div>
                  <select
                    value={newTrTo}
                    onChange={(e) => setNewTrTo(e.target.value)}
                  >
                    <option value="">Target state…</option>
                    {Object.keys(activePlan.states).map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={newTrCond}
                    placeholder="Condition name or expr"
                    onChange={(e) => setNewTrCond(e.target.value)}
                  />
                  <button
                    type="button"
                    className="pd-btn"
                    disabled={!newTrTo || !newTrCond.trim()}
                    onClick={() => {
                      const condText = newTrCond.trim();
                      const isKnownCond = Boolean(
                        resolveCondition(project, condText)
                      );
                      commitProject(
                        addTransition(project, activePlan.name, {
                          from: selectedState.name,
                          to: newTrTo,
                          ...(isKnownCond
                            ? { condition: condText }
                            : { expr: condText }),
                          in: dict(),
                          out: dict(),
                        })
                      );
                      setNewTrCond("");
                    }}
                  >
                    Add transition
                  </button>
                </div>
              ) : null}

              {canMutateGraph ? (
                <button
                  type="button"
                  className="pd-btn pd-btn-danger"
                  onClick={() => {
                    commitProject(
                      deleteState(project, activePlan.name, selectedState.name)
                    );
                    setSelection({ kind: "plan", planName: activePlan.name });
                  }}
                >
                  Delete state
                </button>
              ) : null}
            </div>
          ) : selectedChild && selection?.kind === "child" ? (
            <div className="pd-insp-body">
              <div className="pd-insp-title">Child: {selectedChild.ref}</div>
              <p className="pd-muted pd-small">
                In state {selection.stateName}
              </p>
              {selectedChildTarget?.kind === "plan" ? (
                <button
                  type="button"
                  className="pd-btn"
                  onClick={() => openPlan(selectedChildTarget.name)}
                >
                  Open child plan
                </button>
              ) : null}

              <div className="pd-insp-group">
                <div className="pd-lib-label">Input Key Mappings (in)</div>
                {Object.values(
                  getElementBlackboard(project, selectedChild.ref)
                ).map((ck) => {
                  const current = ownGet(selectedChild.in, ck.name);
                  const compatibleParentKeys = Object.values(
                    activePlan.blackboard
                  ).filter(
                    (pk) => ck.type === "std::any" || pk.type === ck.type
                  );
                  return (
                    <div key={ck.name} className="pd-mapping-row">
                      <span className="pd-mono pd-small">
                        {ck.name} ({ck.type})
                      </span>
                      {!canMutateGraph ? (
                        <span className="pd-mono pd-small">
                          {current
                            ? current.kind === "value"
                              ? `=${current.value}`
                              : current.key
                            : "default"}
                        </span>
                      ) : (
                        <select
                          aria-label={`Map input ${ck.name}`}
                          value={
                            current?.kind === "key"
                              ? `key:${current.key}`
                              : current?.kind === "value"
                              ? `val:${current.value}`
                              : ""
                          }
                          onChange={(e) => {
                            const v = e.target.value;
                            if (!v) {
                              commitProject(
                                setChildInMapping(
                                  project,
                                  activePlan.name,
                                  selection.stateName,
                                  selection.childIndex,
                                  ck.name,
                                  null
                                )
                              );
                            } else if (v.startsWith("key:")) {
                              commitProject(
                                setChildInMapping(
                                  project,
                                  activePlan.name,
                                  selection.stateName,
                                  selection.childIndex,
                                  ck.name,
                                  { kind: "key", key: v.slice(4) }
                                )
                              );
                            }
                          }}
                        >
                          <option value="">(default)</option>
                          {current?.kind === "value" ? (
                            <option value={`val:${current.value}`}>
                              value: {String(current.value)}
                            </option>
                          ) : null}
                          {compatibleParentKeys.map((pk) => (
                            <option key={pk.name} value={`key:${pk.name}`}>
                              {pk.name} ({pk.type})
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="pd-insp-group">
                <div className="pd-lib-label">Output Key Mappings (out)</div>
                {Object.entries(selectedChild.out).map(
                  ([parentKey, childKey]) => (
                    <div key={parentKey} className="pd-mapping-row">
                      <span className="pd-mono pd-small">
                        {parentKey} ⇠ {childKey}
                      </span>
                      {canMutateGraph ? (
                        <button
                          type="button"
                          className="pd-mini-btn"
                          onClick={() =>
                            commitProject(
                              setChildOutMapping(
                                project,
                                activePlan.name,
                                selection.stateName,
                                selection.childIndex,
                                parentKey,
                                null
                              )
                            )
                          }
                        >
                          ×
                        </button>
                      ) : null}
                    </div>
                  )
                )}
              </div>
            </div>
          ) : selectedTransition ? (
            <div className="pd-insp-body">
              <div className="pd-insp-title">
                Transition: {selectedTransition.from} → {selectedTransition.to}
              </div>
              {selectedTransition.condition ? (
                <div className="pd-insp-group">
                  <div className="pd-lib-label">Condition</div>
                  <div className="pd-mono">{selectedTransition.condition}</div>
                  {selectedTransitionCond?.expr ? (
                    <code className="pd-expr-box">
                      {selectedTransitionCond.expr}
                    </code>
                  ) : null}
                </div>
              ) : null}
              {selectedTransition.expr !== undefined ? (
                <div className="pd-insp-group">
                  <label className="pd-lib-label">Inline Expression</label>
                  <input
                    type="text"
                    value={selectedTransition.expr}
                    readOnly={!canMutateGraph}
                    onChange={(e) =>
                      commitProject(
                        updateTransition(
                          project,
                          activePlan.name,
                          selectedTransition.id,
                          {
                            expr: e.target.value,
                          }
                        )
                      )
                    }
                  />
                </div>
              ) : null}
              {canMutateGraph ? (
                <button
                  type="button"
                  className="pd-btn pd-btn-danger"
                  onClick={() => {
                    commitProject(
                      deleteTransition(
                        project,
                        activePlan.name,
                        selectedTransition.id
                      )
                    );
                    setSelection({ kind: "plan", planName: activePlan.name });
                  }}
                >
                  Delete transition
                </button>
              ) : null}
            </div>
          ) : selectedEntryPoint && selection?.kind === "entryPoint" ? (
            <div className="pd-insp-body">
              <div className="pd-insp-title">
                Entry Point: {selectedEntryPoint.task}
              </div>
              <p className="pd-small">
                Initial state: <strong>{selectedEntryPoint.state}</strong>
              </p>
              <p className="pd-small">
                Cardinality: [{selectedEntryPoint.min}..
                {selectedEntryPoint.max >= ALICA_INT_MAX
                  ? "∞"
                  : selectedEntryPoint.max}
                ]
              </p>
              {canMutateGraph ? (
                <button
                  type="button"
                  className="pd-btn pd-btn-danger"
                  onClick={() => {
                    commitProject(
                      deleteEntryPoint(
                        project,
                        activePlan.name,
                        selection.index
                      )
                    );
                    setSelection({ kind: "plan", planName: activePlan.name });
                  }}
                >
                  Delete entry point
                </button>
              ) : null}
            </div>
          ) : (
            /* Default: Plan inspector */
            <div className="pd-insp-body">
              <div className="pd-insp-title">Plan: {activePlan.name}</div>
              <p className="pd-muted pd-small">
                {activePlan.master ? "Master plan" : "Sub-plan"} ·{" "}
                {Object.keys(activePlan.states).length} states ·{" "}
                {activePlan.transitions.length} transitions
              </p>

              {canMutateGraph ? (
                <>
                  <div className="pd-insp-group">
                    <div className="pd-lib-label">Add State</div>
                    <div className="pd-row">
                      <input
                        type="text"
                        value={newStateName}
                        placeholder="State name"
                        onChange={(e) => setNewStateName(e.target.value)}
                      />
                      <button
                        type="button"
                        className="pd-btn"
                        disabled={!newStateName.trim()}
                        onClick={() => {
                          commitProject(
                            addState(project, activePlan.name, newStateName)
                          );
                          setNewStateName("");
                        }}
                      >
                        Add
                      </button>
                    </div>
                  </div>

                  <div className="pd-insp-group">
                    <div className="pd-lib-label">Add Entry Point</div>
                    <input
                      type="text"
                      value={newEpTask}
                      placeholder="Task name"
                      onChange={(e) => setNewEpTask(e.target.value)}
                    />
                    <select
                      value={newEpState}
                      onChange={(e) => setNewEpState(e.target.value)}
                    >
                      <option value="">Initial state…</option>
                      {initialStateChoices.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="pd-btn"
                      disabled={
                        !newEpTask.trim() ||
                        !initialStateChoices.includes(newEpState)
                      }
                      onClick={() => {
                        commitProject(
                          addEntryPoint(project, activePlan.name, {
                            task: newEpTask,
                            state: newEpState,
                            min: 0,
                            max: ALICA_INT_MAX,
                          })
                        );
                        setNewEpTask("");
                      }}
                    >
                      Add entry point
                    </button>
                  </div>

                  <div className="pd-insp-group">
                    <div className="pd-lib-label">
                      Blackboard ({Object.keys(activePlan.blackboard).length})
                    </div>
                    <ul className="pd-lib-list">
                      {Object.values(activePlan.blackboard).map((k) => (
                        <li key={k.name} className="pd-lib-item">
                          <span className="pd-mono pd-lib-name">
                            {k.name}: {k.type}
                          </span>
                          <button
                            type="button"
                            className="pd-mini-btn"
                            onClick={() =>
                              commitProject(
                                deleteBlackboardKey(
                                  project,
                                  activePlan.name,
                                  k.name
                                )
                              )
                            }
                          >
                            ×
                          </button>
                        </li>
                      ))}
                    </ul>
                    <div className="pd-row">
                      <input
                        type="text"
                        value={newKeyName}
                        placeholder="Key name"
                        onChange={(e) => setNewKeyName(e.target.value)}
                      />
                      <select
                        value={newKeyType}
                        onChange={(e) => setNewKeyType(e.target.value)}
                      >
                        <option value="double">double</option>
                        <option value="int64">int64</option>
                        <option value="bool">bool</option>
                        <option value="std::string">std::string</option>
                      </select>
                      <button
                        type="button"
                        className="pd-btn"
                        disabled={!newKeyName.trim()}
                        onClick={() => {
                          commitProject(
                            addBlackboardKey(project, activePlan.name, {
                              name: newKeyName,
                              type: newKeyType,
                            })
                          );
                          setNewKeyName("");
                        }}
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="pd-insp-group">
                    <div className="pd-lib-label">Rename Plan Project-Wide</div>
                    <div className="pd-row">
                      <input
                        type="text"
                        value={renameDraft}
                        placeholder={activePlan.name}
                        onChange={(e) => setRenameDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="pd-btn"
                        disabled={!renameDraft.trim()}
                        onClick={() => {
                          const nextName = renameDraft.trim();
                          const updated = renameElementProjectWide(
                            project,
                            "plan",
                            activePlan.name,
                            nextName
                          );
                          if (updated !== project) {
                            commitProject(updated);
                            setBreadcrumb((prev) =>
                              prev.map((p) =>
                                p === activePlan.name ? nextName : p
                              )
                            );
                          }
                          setRenameDraft("");
                        }}
                      >
                        Rename
                      </button>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          )}
        </aside>
      </div>

      {/* Bottom Problems pane */}
      <div className="pd-problems">
        <div className="pd-problems-header">
          <strong>Problems ({allFindings.length})</strong>
        </div>
        {allFindings.length === 0 ? (
          <div className="pd-muted pd-small pd-problems-empty">
            No problems detected.
          </div>
        ) : (
          <ul className="pd-problems-list">
            {allFindings.map((f, idx) => (
              <li key={idx}>
                <button
                  type="button"
                  className={`pd-problem-row pd-problem-${f.severity}`}
                  onClick={() => {
                    if (f.plan && ownHas(project?.plans, f.plan)) {
                      openPlan(f.plan);
                      setTab("canvas");
                      if (
                        f.element &&
                        ownHas(
                          ownGet(project?.plans, f.plan)?.states,
                          f.element
                        )
                      ) {
                        setSelection({
                          kind: "state",
                          planName: f.plan,
                          stateName: f.element,
                        });
                      }
                    }
                  }}
                >
                  <span className="pd-problem-sev">{f.severity}</span>
                  <code className="pd-problem-code">{f.code}</code>
                  <span>{f.message}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
