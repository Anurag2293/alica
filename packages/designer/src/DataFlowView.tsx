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
    <div className="pd-dataflow">
      <div className="pd-dataflow-grid">
        <div className="pd-df-panel">
          <h3>Plan Blackboard ({planName})</h3>
          {flow.planKeys.length === 0 ? (
            <p className="pd-muted">No plan-local blackboard keys declared.</p>
          ) : (
            <ul className="pd-df-key-list">
              {flow.planKeys.map((k) => {
                const active = tracedKey === k.name;
                return (
                  <li key={k.name}>
                    <button
                      type="button"
                      className={`pd-df-key-btn${active ? " active" : ""}`}
                      onClick={() => setTracedKey(active ? null : k.name)}
                    >
                      <span className="pd-mono">{k.name}</span>
                      <span className="pd-type-badge">{k.type}</span>
                      {k.default !== undefined ? (
                        <span className="pd-muted pd-small">= {k.default}</span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="pd-muted pd-small">
            Click a blackboard key to trace its flow up and down the plan
            hierarchy.
          </p>
        </div>

        <div className="pd-df-panel pd-df-wires">
          <h3>Key Mappings ({flow.wires.length})</h3>
          {flow.wires.length === 0 ? (
            <p className="pd-muted">
              No input or output key mappings in this plan.
            </p>
          ) : (
            <ul className="pd-wire-list">
              {flow.wires.map((w) => {
                const col = flow.columns.find((c) => c.id === w.targetColumnId);
                const highlighted =
                  tracedKey !== null && w.parentKey === tracedKey;
                return (
                  <li
                    key={w.id}
                    className={`pd-wire-row${w.mismatch ? " mismatch" : ""}${
                      highlighted ? " traced" : ""
                    }`}
                  >
                    <span className="pd-mono">
                      {w.parentKey ? w.parentKey : `val(${w.literalValue})`}
                    </span>
                    <span className="pd-wire-arrow">
                      {w.direction === "in" ? "──▶" : "◀──"}
                    </span>
                    <span className="pd-mono">
                      {col?.title}.{w.targetKey}
                    </span>
                    <span className="pd-muted pd-small">({col?.subtitle})</span>
                    {w.mismatch && w.reason ? (
                      <span className="pd-wire-error">{w.reason}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {tracedKey ? (
        <div className="pd-df-panel pd-trace-panel">
          <div className="pd-trace-header">
            <h3>
              Key Trace:{" "}
              <code>
                {planName}.{tracedKey}
              </code>
            </h3>
            <button
              type="button"
              className="pd-btn"
              onClick={() => setTracedKey(null)}
            >
              Clear trace
            </button>
          </div>
          {traceHops.length === 0 ? (
            <p className="pd-muted">
              This key is not mapped to any parent, child, or condition.
            </p>
          ) : (
            <ul className="pd-wire-list">
              {traceHops.map((hop, idx) => (
                <li
                  key={idx}
                  className={`pd-wire-row${
                    hop.typeMismatch ? " mismatch" : ""
                  }`}
                >
                  <span className="pd-type-badge">
                    {hop.direction === "up" ? "UP" : "DOWN"} · d{hop.depth}
                  </span>
                  <span className="pd-mono">
                    {hop.fromPlan}.{hop.fromKey}
                  </span>
                  <span>{hop.flow === "in" ? "──▶" : "◀──"}</span>
                  {hop.toKind === "plan" ? (
                    <button
                      type="button"
                      className="pd-link-btn pd-mono"
                      onClick={() => onOpenPlan(hop.toName)}
                    >
                      {hop.toName}.{hop.toKey}
                    </button>
                  ) : (
                    <span className="pd-mono">
                      {hop.toName}.{hop.toKey} ({hop.toKind})
                    </span>
                  )}
                  {hop.typeMismatch ? (
                    <span className="pd-wire-error">type mismatch</span>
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
