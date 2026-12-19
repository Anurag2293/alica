import { useMemo, useState } from "react";

import { buildPlanDataFlow, traceKeyAcrossHierarchy } from "./dataflow.js";
import type { AlicaProject } from "./model.js";

export interface DataFlowViewProps {
  project: AlicaProject;
  planName: string;
  onOpenPlan: (planName: string) => void;
}

export function DataFlowView({
  project,
  planName,
  onOpenPlan,
}: DataFlowViewProps) {
  const flow = useMemo(
    () => buildPlanDataFlow(project, planName),
    [project, planName]
  );
  const [tracedKey, setTracedKey] = useState<string | null>(null);

  const traceHops = useMemo(() => {
    if (!tracedKey) return [];
    return traceKeyAcrossHierarchy(project, planName, tracedKey);
  }, [project, planName, tracedKey]);

  return (
    <div className="ad-dataflow">
      <div className="ad-dataflow-grid">
        <div className="ad-df-panel">
          <h3>Plan Blackboard ({planName})</h3>
          {flow.planKeys.length === 0 ? (
            <p className="ad-muted">No plan-local blackboard keys declared.</p>
          ) : (
            <ul className="ad-df-key-list">
              {flow.planKeys.map((k) => {
                const active = tracedKey === k.name;
                return (
                  <li key={k.name}>
                    <button
                      type="button"
                      className={`ad-df-key-btn${active ? " active" : ""}`}
                      onClick={() => setTracedKey(active ? null : k.name)}
                    >
                      <span className="ad-mono">{k.name}</span>
                      <span className="ad-type-badge">{k.type}</span>
                      {k.default !== undefined ? (
                        <span className="ad-muted ad-small">= {k.default}</span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="ad-muted ad-small">
            Click a blackboard key to trace its flow up and down the plan
            hierarchy.
          </p>
        </div>

        <div className="ad-df-panel ad-df-wires">
          <h3>Key Mappings ({flow.wires.length})</h3>
          {flow.wires.length === 0 ? (
            <p className="ad-muted">
              No input or output key mappings in this plan.
            </p>
          ) : (
            <ul className="ad-wire-list">
              {flow.wires.map((w) => {
                const col = flow.columns.find((c) => c.id === w.targetColumnId);
                const highlighted =
                  tracedKey !== null && w.parentKey === tracedKey;
                return (
                  <li
                    key={w.id}
                    className={`ad-wire-row${w.mismatch ? " mismatch" : ""}${
                      highlighted ? " traced" : ""
                    }`}
                  >
                    <span className="ad-mono">
                      {w.parentKey ? w.parentKey : `val(${w.literalValue})`}
                    </span>
                    <span className="ad-wire-arrow">
                      {w.direction === "in" ? "──▶" : "◀──"}
                    </span>
                    <span className="ad-mono">
                      {col?.title}.{w.targetKey}
                    </span>
                    <span className="ad-muted ad-small">({col?.subtitle})</span>
                    {w.mismatch && w.reason ? (
                      <span className="ad-wire-error">{w.reason}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {tracedKey ? (
        <div className="ad-df-panel ad-trace-panel">
          <div className="ad-trace-header">
            <h3>
              Key Trace:{" "}
              <code>
                {planName}.{tracedKey}
              </code>
            </h3>
            <button
              type="button"
              className="ad-btn"
              onClick={() => setTracedKey(null)}
            >
              Clear trace
            </button>
          </div>
          {traceHops.length === 0 ? (
            <p className="ad-muted">
              This key is not mapped to any parent, child, or condition.
            </p>
          ) : (
            <ul className="ad-wire-list">
              {traceHops.map((hop, idx) => (
                <li
                  key={idx}
                  className={`ad-wire-row${
                    hop.typeMismatch ? " mismatch" : ""
                  }`}
                >
                  <span className="ad-type-badge">
                    {hop.direction === "up" ? "UP" : "DOWN"} · d{hop.depth}
                  </span>
                  <span className="ad-mono">
                    {hop.fromPlan}.{hop.fromKey}
                  </span>
                  <span>{hop.flow === "in" ? "──▶" : "◀──"}</span>
                  {hop.toKind === "plan" ? (
                    <button
                      type="button"
                      className="ad-link-btn ad-mono"
                      onClick={() => onOpenPlan(hop.toName)}
                    >
                      {hop.toName}.{hop.toKey}
                    </button>
                  ) : (
                    <span className="ad-mono">
                      {hop.toName}.{hop.toKey} ({hop.toKind})
                    </span>
                  )}
                  {hop.typeMismatch ? (
                    <span className="ad-wire-error">type mismatch</span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
