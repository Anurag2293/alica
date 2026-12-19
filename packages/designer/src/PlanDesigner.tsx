import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { DataFlowView } from "./DataFlowView.js";
import {
  type AlicaProject,
  type DesignerFinding,
  type HierarchyNode,
  buildHierarchy,
  buildUsageIndex,
  checkProjectClient,
  getElementBlackboard,
  parseAlicaYaml,
  serializeProjectToYaml,
} from "./model.js";
import {
  addBlackboardKey,
  addChildToState,
  addEntryPoint,
  addState,
  addTransition,
  autoArrangePlan,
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
  readOnly?: boolean;
  externalFindings?: DesignerFinding[];
  liveAgents?: LiveAgentHighlight[];
  onChangeYaml?: (nextYaml: string) => void;
}

type DesignerTab = "canvas" | "dataflow" | "roles" | "yaml";

const MAX_HISTORY = 50;

export function PlanDesigner({
  yaml,
  readOnly = false,
  externalFindings = [],
  liveAgents = [],
  onChangeYaml,
}: PlanDesignerProps) {
  const initialParsed = useMemo(() => parseAlicaYaml(yaml), [yaml]);
  const [project, setProject] = useState<AlicaProject | null>(
    initialParsed.project
  );
  const [parseError, setParseError] = useState<string | null>(
    initialParsed.error
  );
  const [rawYaml, setRawYaml] = useState<string>(yaml);
  const [undoStack, setUndoStack] = useState<AlicaProject[]>([]);
  const [redoStack, setRedoStack] = useState<AlicaProject[]>([]);
  const lastPropYamlRef = useRef<string>(yaml);
  const rawYamlRef = useRef<string>(yaml);
  rawYamlRef.current = rawYaml;

  // Sync only when the external `yaml` prop itself changes to a value different from our current text.
  useEffect(() => {
    if (yaml === lastPropYamlRef.current) return;
    lastPropYamlRef.current = yaml;
    if (yaml === rawYamlRef.current) return;
    const parsed = parseAlicaYaml(yaml);
    setRawYaml(yaml);
    setParseError(parsed.error);
    if (parsed.project) {
      setProject(parsed.project);
      setUndoStack([]);
      setRedoStack([]);
    }
  }, [yaml]);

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

  const hierarchy = useMemo(
    () => (project ? buildHierarchy(project) : []),
    [project]
  );
  const usage = useMemo(
    () =>
      project ? buildUsageIndex(project) : { planUseCount: {}, usedIn: {} },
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
    if (top && project.plans[top]) return top;
    return defaultPlanName;
  }, [project, breadcrumb, defaultPlanName]);

  const activePlan = project?.plans[activePlanName] ?? null;

  const clientFindings = useMemo(
    () => (project ? checkProjectClient(project) : []),
    [project]
  );
  const allFindings = useMemo(() => {
    const list: DesignerFinding[] = [];
    if (parseError) {
      list.push({ severity: "error", code: "yaml-parse", message: parseError });
    }
    list.push(...clientFindings, ...externalFindings);
    return list;
  }, [parseError, clientFindings, externalFindings]);

  const commitProject = useCallback(
    (next: AlicaProject, recordUndo = true) => {
      if (readOnly || !project) return;
      if (recordUndo) {
        setUndoStack((prev) => [...prev.slice(-(MAX_HISTORY - 1)), project]);
        setRedoStack([]);
      }
      setProject(next);
      const serialized = serializeProjectToYaml(next);
      setRawYaml(serialized);
      setParseError(null);
      onChangeYaml?.(serialized);
    },
    [project, readOnly, onChangeYaml]
  );

  const handleUndo = useCallback(() => {
    if (readOnly || !project || undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1]!;
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, project]);
    setProject(previous);
    const serialized = serializeProjectToYaml(previous);
    setRawYaml(serialized);
    onChangeYaml?.(serialized);
  }, [project, readOnly, undoStack, onChangeYaml]);

  const handleRedo = useCallback(() => {
    if (readOnly || !project || redoStack.length === 0) return;
    const restored = redoStack[redoStack.length - 1]!;
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, project]);
    setProject(restored);
    const serialized = serializeProjectToYaml(restored);
    setRawYaml(serialized);
    onChangeYaml?.(serialized);
  }, [project, readOnly, redoStack, onChangeYaml]);

  const openPlan = useCallback(
    (planName: string, resetPath?: string[]) => {
      if (!project || !project.plans[planName]) return;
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
      setRawYaml(nextText);
      onChangeYaml?.(nextText);
      const parsed = parseAlicaYaml(nextText);
      setParseError(parsed.error);
      if (parsed.project) {
        setProject((prev) =>
          prev ? { ...parsed.project!, layout: prev.layout } : parsed.project
        );
      }
    },
    [onChangeYaml]
  );

  const renderHierarchyNode = (node: HierarchyNode) => {
    const isActive = node.planName === activePlanName;
    return (
      <li key={node.path.join("/")}>
        <button
          type="button"
          className={`ad-tree-btn${isActive ? " active" : ""}`}
          style={{ paddingLeft: `${0.5 + node.depth * 0.85}rem` }}
          onClick={() => openPlan(node.planName, node.path)}
        >
          <span className="ad-dot ad-dot-plan" />
          <span>{node.planName}</span>
          {node.usedCount > 1 ? (
            <span className="ad-count-badge">×{node.usedCount}</span>
          ) : null}
          {node.isCycle ? <span className="ad-warn-badge">cycle</span> : null}
        </button>
        {node.children.length > 0 ? (
          <ul className="ad-tree-list">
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
      ? activePlan.states[selection.stateName] ?? null
      : null;

  const selectedChild =
    activePlan &&
    selection?.kind === "child" &&
    selection.planName === activePlan.name
      ? activePlan.states[selection.stateName]?.children[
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

  const crumbs =
    breadcrumb.length > 0 ? breadcrumb : activePlanName ? [activePlanName] : [];

  return (
    <div className="ad-root">
      {/* Top toolbar */}
      <div className="ad-toolbar">
        <div className="ad-breadcrumb" aria-label="Plan breadcrumb">
          {crumbs.map((name, idx) => (
            <span key={`${name}-${idx}`} className="ad-crumb-item">
              {idx > 0 ? <span className="ad-crumb-sep">/</span> : null}
              <button
                type="button"
                className={`ad-crumb-btn${
                  idx === crumbs.length - 1 ? " active" : ""
                }`}
                onClick={() => openPlan(name, crumbs.slice(0, idx + 1))}
              >
                {name}
              </button>
            </span>
          ))}
        </div>

        <div className="ad-tabs" role="tablist">
          {(["canvas", "dataflow", "roles", "yaml"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              className={`ad-tab-btn${tab === t ? " active" : ""}`}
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

        <div className="ad-toolbar-actions">
          {!readOnly ? (
            <>
              <button
                type="button"
                className="ad-btn"
                onClick={handleUndo}
                disabled={undoStack.length === 0}
              >
                Undo
              </button>
              <button
                type="button"
                className="ad-btn"
                onClick={handleRedo}
                disabled={redoStack.length === 0}
              >
                Redo
              </button>
            </>
          ) : null}
          {tab === "canvas" && activePlan && project ? (
            <>
              <button
                type="button"
                className="ad-btn"
                onClick={() =>
                  setProject(autoArrangePlan(project, activePlan.name))
                }
              >
                Auto-arrange
              </button>
              <label className="ad-checkbox">
                <input
                  type="checkbox"
                  checked={snapToGrid}
                  onChange={(e) => setSnapToGrid(e.target.checked)}
                />
                Snap
              </label>
              <label className="ad-checkbox">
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

      {/* Main 3-pane body */}
      <div className="ad-workspace">
        {/* Left pane: Hierarchy + Library */}
        <aside className="ad-sidebar">
          <div className="ad-section">
            <h3>Hierarchy</h3>
            {hierarchy.length === 0 ? (
              <p className="ad-muted ad-small">No plans defined.</p>
            ) : (
              <ul className="ad-tree-list">
                {hierarchy.map((root) => renderHierarchyNode(root))}
              </ul>
            )}
          </div>

          {project ? (
            <div className="ad-section">
              <h3>Library</h3>
              <div className="ad-lib-group">
                <div className="ad-lib-label">
                  Behaviours ({Object.keys(project.behaviours).length})
                </div>
                <ul className="ad-lib-list">
                  {Object.keys(project.behaviours).map((bName) => {
                    const uses = usage.usedIn[`element:${bName}`]?.length ?? 0;
                    return (
                      <li key={bName} className="ad-lib-item">
                        <span className="ad-dot ad-dot-behaviour" />
                        <span className="ad-lib-name" title={bName}>
                          {bName}
                        </span>
                        <span className="ad-count-badge">{uses}</span>
                        {!readOnly &&
                        selectedState &&
                        !selectedState.terminal &&
                        activePlan ? (
                          <button
                            type="button"
                            className="ad-mini-btn"
                            title={`Add ${bName} to ${selectedState.name}`}
                            onClick={() =>
                              commitProject(
                                addChildToState(
                                  project,
                                  activePlan.name,
                                  selectedState.name,
                                  bName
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

              <div className="ad-lib-group">
                <div className="ad-lib-label">
                  Plans ({Object.keys(project.plans).length})
                </div>
                <ul className="ad-lib-list">
                  {Object.keys(project.plans).map((pName) => (
                    <li key={pName} className="ad-lib-item">
                      <span className="ad-dot ad-dot-plan" />
                      <button
                        type="button"
                        className="ad-link-btn ad-lib-name"
                        onClick={() => openPlan(pName)}
                      >
                        {pName}
                      </button>
                      {!readOnly &&
                      selectedState &&
                      !selectedState.terminal &&
                      activePlan &&
                      pName !== activePlan.name ? (
                        <button
                          type="button"
                          className="ad-mini-btn"
                          title={`Add ${pName} to ${selectedState.name}`}
                          onClick={() =>
                            commitProject(
                              addChildToState(
                                project,
                                activePlan.name,
                                selectedState.name,
                                pName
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

              <div className="ad-lib-group">
                <div className="ad-lib-label">
                  Conditions ({Object.keys(project.conditions).length})
                </div>
                <ul className="ad-lib-list">
                  {Object.keys(project.conditions).map((cName) => (
                    <li key={cName} className="ad-lib-item">
                      <span className="ad-dot ad-dot-cond" />
                      <span className="ad-lib-name">{cName}</span>
                      <span className="ad-count-badge">
                        {usage.usedIn[`condition:${cName}`]?.length ?? 0}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}
        </aside>

        {/* Center pane */}
        <div className="ad-center">
          {tab === "yaml" ? (
            <textarea
              className="ad-yaml-textarea"
              value={rawYaml}
              readOnly={readOnly}
              spellCheck={false}
              aria-label="ALICA YAML source"
              onChange={(e) => handleRawYamlChange(e.target.value)}
            />
          ) : !project || !activePlan ? (
            <div className="ad-empty">
              {parseError ? (
                <p className="ad-error-text">YAML parse error: {parseError}</p>
              ) : (
                <p className="ad-muted">No plan available to display.</p>
              )}
            </div>
          ) : tab === "canvas" ? (
            <PlanCanvas
              project={project}
              plan={activePlan}
              selection={selection}
              readOnly={readOnly}
              snapToGrid={snapToGrid}
              lockLayout={lockLayout}
              liveAgents={liveAgents}
              onSelect={setSelection}
              onOpenPlan={(name) => openPlan(name)}
              onMoveState={(stateName, pos) =>
                setProject((prev) =>
                  prev
                    ? moveStateNode(prev, activePlan.name, stateName, pos)
                    : prev
                )
              }
              onMoveEntryPoint={(taskKey, pos) =>
                setProject((prev) =>
                  prev
                    ? moveEntryPointNode(prev, activePlan.name, taskKey, pos)
                    : prev
                )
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
              readOnly={readOnly}
              onUpdatePriority={(roleName, taskName, prio) =>
                commitProject(
                  updateRolePriority(project, roleName, taskName, prio)
                )
              }
            />
          )}
        </div>

        {/* Right pane: Contextual Inspector */}
        <aside className="ad-inspector">
          <h3>Inspector</h3>
          {!project || !activePlan ? (
            <p className="ad-muted ad-small">
              Select a plan element to inspect.
            </p>
          ) : selectedState ? (
            <div className="ad-insp-body">
              <div className="ad-insp-title">State: {selectedState.name}</div>
              {selectedState.terminal ? (
                <div className="ad-type-badge">
                  terminal: {selectedState.terminal}
                </div>
              ) : null}

              {!readOnly ? (
                <div className="ad-insp-group">
                  <label className="ad-small">Rename state</label>
                  <div className="ad-row">
                    <input
                      type="text"
                      value={renameDraft}
                      placeholder={selectedState.name}
                      onChange={(e) => setRenameDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="ad-btn"
                      onClick={() => {
                        if (!renameDraft.trim()) return;
                        const nextName = renameDraft.trim();
                        commitProject(
                          renameState(
                            project,
                            activePlan.name,
                            selectedState.name,
                            nextName
                          )
                        );
                        setSelection({
                          kind: "state",
                          planName: activePlan.name,
                          stateName: nextName,
                        });
                        setRenameDraft("");
                      }}
                    >
                      Rename
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="ad-insp-group">
                <div className="ad-lib-label">
                  Children ({selectedState.children.length})
                </div>
                {selectedState.children.length === 0 ? (
                  <p className="ad-muted ad-small">No children assigned.</p>
                ) : (
                  <ul className="ad-lib-list">
                    {selectedState.children.map((c, idx) => (
                      <li key={idx} className="ad-lib-item">
                        <button
                          type="button"
                          className="ad-link-btn ad-lib-name"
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
                        {!readOnly ? (
                          <button
                            type="button"
                            className="ad-mini-btn"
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

              {!readOnly ? (
                <div className="ad-insp-group">
                  <div className="ad-lib-label">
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
                    className="ad-btn"
                    disabled={!newTrTo || !newTrCond.trim()}
                    onClick={() => {
                      const condText = newTrCond.trim();
                      const isKnownCond = Boolean(project.conditions[condText]);
                      commitProject(
                        addTransition(project, activePlan.name, {
                          from: selectedState.name,
                          to: newTrTo,
                          ...(isKnownCond
                            ? { condition: condText }
                            : { expr: condText }),
                          in: {},
                          out: {},
                        })
                      );
                      setNewTrCond("");
                    }}
                  >
                    Add transition
                  </button>
                </div>
              ) : null}

              {!readOnly ? (
                <button
                  type="button"
                  className="ad-btn ad-btn-danger"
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
            <div className="ad-insp-body">
              <div className="ad-insp-title">Child: {selectedChild.ref}</div>
              <p className="ad-muted ad-small">
                In state {selection.stateName}
              </p>
              {project.plans[selectedChild.ref] ? (
                <button
                  type="button"
                  className="ad-btn"
                  onClick={() => openPlan(selectedChild.ref)}
                >
                  Open child plan
                </button>
              ) : null}

              <div className="ad-insp-group">
                <div className="ad-lib-label">Input Key Mappings (in)</div>
                {Object.values(
                  getElementBlackboard(project, selectedChild.ref)
                ).map((ck) => {
                  const current = selectedChild.in[ck.name];
                  const compatibleParentKeys = Object.values(
                    activePlan.blackboard
                  ).filter((pk) => pk.type === ck.type);
                  return (
                    <div key={ck.name} className="ad-mapping-row">
                      <span className="ad-mono ad-small">
                        {ck.name} ({ck.type})
                      </span>
                      {readOnly ? (
                        <span className="ad-mono ad-small">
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

              <div className="ad-insp-group">
                <div className="ad-lib-label">Output Key Mappings (out)</div>
                {Object.entries(selectedChild.out).map(
                  ([parentKey, childKey]) => (
                    <div key={parentKey} className="ad-mapping-row">
                      <span className="ad-mono ad-small">
                        {parentKey} ⇠ {childKey}
                      </span>
                      {!readOnly ? (
                        <button
                          type="button"
                          className="ad-mini-btn"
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
            <div className="ad-insp-body">
              <div className="ad-insp-title">
                Transition: {selectedTransition.from} → {selectedTransition.to}
              </div>
              {selectedTransition.condition ? (
                <div className="ad-insp-group">
                  <div className="ad-lib-label">Condition</div>
                  <div className="ad-mono">{selectedTransition.condition}</div>
                  {project.conditions[selectedTransition.condition]?.expr ? (
                    <code className="ad-expr-box">
                      {project.conditions[selectedTransition.condition]!.expr}
                    </code>
                  ) : null}
                </div>
              ) : null}
              {selectedTransition.expr !== undefined ? (
                <div className="ad-insp-group">
                  <label className="ad-lib-label">Inline Expression</label>
                  <input
                    type="text"
                    value={selectedTransition.expr}
                    readOnly={readOnly}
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
              {!readOnly ? (
                <button
                  type="button"
                  className="ad-btn ad-btn-danger"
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
            <div className="ad-insp-body">
              <div className="ad-insp-title">
                Entry Point: {selectedEntryPoint.task}
              </div>
              <p className="ad-small">
                Initial state: <strong>{selectedEntryPoint.state}</strong>
              </p>
              <p className="ad-small">
                Cardinality: [{selectedEntryPoint.min}..
                {selectedEntryPoint.max >= 2147483647
                  ? "∞"
                  : selectedEntryPoint.max}
                ]
              </p>
              {!readOnly ? (
                <button
                  type="button"
                  className="ad-btn ad-btn-danger"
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
            <div className="ad-insp-body">
              <div className="ad-insp-title">Plan: {activePlan.name}</div>
              <p className="ad-muted ad-small">
                {activePlan.master ? "Master plan" : "Sub-plan"} ·{" "}
                {Object.keys(activePlan.states).length} states ·{" "}
                {activePlan.transitions.length} transitions
              </p>

              {!readOnly ? (
                <>
                  <div className="ad-insp-group">
                    <div className="ad-lib-label">Add State</div>
                    <div className="ad-row">
                      <input
                        type="text"
                        value={newStateName}
                        placeholder="State name"
                        onChange={(e) => setNewStateName(e.target.value)}
                      />
                      <button
                        type="button"
                        className="ad-btn"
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

                  <div className="ad-insp-group">
                    <div className="ad-lib-label">Add Entry Point</div>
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
                      {Object.keys(activePlan.states).map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="ad-btn"
                      disabled={!newEpTask.trim() || !newEpState}
                      onClick={() => {
                        commitProject(
                          addEntryPoint(project, activePlan.name, {
                            task: newEpTask,
                            state: newEpState,
                            min: 0,
                            max: 1,
                          })
                        );
                        setNewEpTask("");
                      }}
                    >
                      Add entry point
                    </button>
                  </div>

                  <div className="ad-insp-group">
                    <div className="ad-lib-label">
                      Blackboard ({Object.keys(activePlan.blackboard).length})
                    </div>
                    <ul className="ad-lib-list">
                      {Object.values(activePlan.blackboard).map((k) => (
                        <li key={k.name} className="ad-lib-item">
                          <span className="ad-mono ad-lib-name">
                            {k.name}: {k.type}
                          </span>
                          <button
                            type="button"
                            className="ad-mini-btn"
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
                    <div className="ad-row">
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
                        <option value="string">string</option>
                      </select>
                      <button
                        type="button"
                        className="ad-btn"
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

                  <div className="ad-insp-group">
                    <div className="ad-lib-label">Rename Plan Project-Wide</div>
                    <div className="ad-row">
                      <input
                        type="text"
                        value={renameDraft}
                        placeholder={activePlan.name}
                        onChange={(e) => setRenameDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="ad-btn"
                        disabled={!renameDraft.trim()}
                        onClick={() => {
                          const nextName = renameDraft.trim();
                          commitProject(
                            renameElementProjectWide(
                              project,
                              "plan",
                              activePlan.name,
                              nextName
                            )
                          );
                          setBreadcrumb((prev) =>
                            prev.map((p) =>
                              p === activePlan.name ? nextName : p
                            )
                          );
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
      <div className="ad-problems">
        <div className="ad-problems-header">
          <strong>Problems ({allFindings.length})</strong>
        </div>
        {allFindings.length === 0 ? (
          <div className="ad-muted ad-small ad-problems-empty">
            No problems detected.
          </div>
        ) : (
          <ul className="ad-problems-list">
            {allFindings.map((f, idx) => (
              <li key={idx}>
                <button
                  type="button"
                  className={`ad-problem-row ad-problem-${f.severity}`}
                  onClick={() => {
                    if (f.plan && project?.plans[f.plan]) {
                      openPlan(f.plan);
                      setTab("canvas");
                      if (
                        f.element &&
                        project.plans[f.plan]!.states[f.element]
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
                  <span className="ad-problem-sev">{f.severity}</span>
                  <code className="ad-problem-code">{f.code}</code>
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
