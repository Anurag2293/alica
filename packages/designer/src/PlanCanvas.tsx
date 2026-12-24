import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  ALICA_INT_MAX,
  type AlicaProject,
  type ElementKind,
  type PlanDef,
  type Point2D,
  dict,
  getElementBlackboards,
  ownGet,
  ownSet,
  resolveElementTarget,
} from "./model.js";
import { computeAutoLayout, snapPoint } from "./operations.js";

export type CanvasSelection =
  | { kind: "plan"; planName: string }
  | { kind: "state"; planName: string; stateName: string }
  | { kind: "child"; planName: string; stateName: string; childIndex: number }
  | { kind: "transition"; planName: string; transitionId: string }
  | { kind: "entryPoint"; planName: string; index: number };

export interface LiveAgentHighlight {
  agentId: string;
  agentName: string;
  colour?: string;
  planName: string;
  stateName?: string;
  taskName?: string;
}

export interface PlanCanvasProps {
  project: AlicaProject;
  plan: PlanDef;
  selection: CanvasSelection | null;
  readOnly?: boolean;
  snapToGrid?: boolean;
  lockLayout?: boolean;
  liveAgents?: LiveAgentHighlight[];
  onSelect: (sel: CanvasSelection) => void;
  onOpenPlan: (planName: string) => void;
  onMoveState: (stateName: string, pos: Point2D) => void;
  onMoveEntryPoint: (epKey: string, pos: Point2D) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  resetInteractionKey?: number;
}

const STATE_RADIUS = 20;
const CHILD_WIDTH = 172;
const CHILD_HEIGHT = 26;
const CHILD_GAP = 6;

const KIND_COLOR: Record<ElementKind, string> = {
  plan: "#8b5cf6",
  behaviour: "#14b8a6",
  plantype: "#ec4899",
  placeholder: "#94a3b8",
  unknown: "#ef4444",
};

function childHasMappingError(
  project: AlicaProject,
  plan: PlanDef,
  ref: string,
  inMap: PlanDef["states"][string]["children"][number]["in"],
  outMap: PlanDef["states"][string]["children"][number]["out"]
): boolean {
  if (resolveElementTarget(project, ref).kind === "unknown") return true;
  const childBoards = getElementBlackboards(project, ref);
  if (
    childBoards.length === 0 &&
    (Object.keys(inMap).length > 0 || Object.keys(outMap).length > 0)
  ) {
    return true;
  }
  for (const [childKey, mapping] of Object.entries(inMap)) {
    const parentDef =
      mapping.kind === "key" && mapping.key
        ? ownGet(plan.blackboard, mapping.key)
        : undefined;
    if (mapping.kind === "key" && mapping.key && !parentDef) return true;
    for (const { blackboard: childBb } of childBoards) {
      const targetDef = ownGet(childBb, childKey);
      if (!targetDef) return true;
      if (
        parentDef &&
        targetDef.type !== "std::any" &&
        parentDef.type !== targetDef.type
      ) {
        return true;
      }
    }
  }
  for (const [parentKey, childKey] of Object.entries(outMap)) {
    const parentDef = ownGet(plan.blackboard, parentKey);
    if (!parentDef) return true;
    for (const { blackboard: childBb } of childBoards) {
      const targetDef = ownGet(childBb, childKey);
      if (
        !targetDef ||
        (parentDef.type !== "std::any" && parentDef.type !== targetDef.type)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function PlanCanvas({
  project,
  plan,
  selection,
  readOnly = false,
  snapToGrid = true,
  lockLayout = false,
  liveAgents = [],
  onSelect,
  onOpenPlan,
  onMoveState,
  onMoveEntryPoint,
  onDragStart,
  onDragEnd,
  resetInteractionKey,
}: PlanCanvasProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const isDraggingRef = useRef(false);
  const [dragState, setDragState] = useState<{
    kind: "state" | "entryPoint";
    key: string;
    offsetX: number;
    offsetY: number;
  } | null>(null);

  useEffect(() => {
    isDraggingRef.current = false;
    setDragState(null);
  }, [resetInteractionKey]);

  const layout = useMemo(() => {
    const computed = computeAutoLayout(plan);
    const stored = ownGet(project.layout, plan.name);
    if (!stored) return computed;
    const entryPoints = dict<Point2D>();
    for (const [k, pt] of Object.entries(computed.entryPoints))
      ownSet(entryPoints, k, pt);
    for (const [k, pt] of Object.entries(stored.entryPoints))
      ownSet(entryPoints, k, pt);
    const states = dict<Point2D>();
    for (const [k, pt] of Object.entries(computed.states))
      ownSet(states, k, pt);
    for (const [k, pt] of Object.entries(stored.states)) ownSet(states, k, pt);
    return { entryPoints, states };
  }, [plan, project.layout]);

  // Map transition ID -> synchronisation name for orange sync bars (parallel-edge safe!)
  const syncByTransitionId = useMemo(() => {
    const map = new Map<string, string>();
    for (const sync of Object.values(plan.synchronisations)) {
      for (const trId of sync.transitionIds) {
        map.set(trId, sync.name);
      }
    }
    return map;
  }, [plan.synchronisations]);

  const liveByState = useMemo(() => {
    const map = new Map<string, LiveAgentHighlight[]>();
    for (const a of liveAgents) {
      if (a.planName !== plan.name || !a.stateName) continue;
      const list = map.get(a.stateName) ?? [];
      list.push(a);
      map.set(a.stateName, list);
    }
    return map;
  }, [liveAgents, plan.name]);

  const canvasBounds = useMemo(() => {
    let maxX = 820;
    let maxY = 460;
    for (const pos of Object.values(layout.entryPoints)) {
      if (pos.x + 160 > maxX) maxX = pos.x + 160;
      if (pos.y + 80 > maxY) maxY = pos.y + 80;
    }
    for (const [stName, pos] of Object.entries(layout.states)) {
      const childCount = ownGet(plan.states, stName)?.children.length ?? 0;
      const bottom =
        pos.y + STATE_RADIUS + 40 + childCount * (CHILD_HEIGHT + CHILD_GAP);
      if (pos.x + 160 > maxX) maxX = pos.x + 160;
      if (bottom > maxY) maxY = bottom;
    }
    return { width: Math.ceil(maxX), height: Math.ceil(maxY) };
  }, [layout, plan.states]);

  function toSvgCoords(e: ReactPointerEvent<SVGElement>): Point2D {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }

  function startDrag(
    e: ReactPointerEvent<SVGGElement>,
    kind: "state" | "entryPoint",
    key: string,
    origin: Point2D
  ) {
    if (readOnly || lockLayout) return;
    e.stopPropagation();
    const pt = toSvgCoords(e);
    isDraggingRef.current = true;
    onDragStart?.();
    setDragState({
      kind,
      key,
      offsetX: pt.x - origin.x,
      offsetY: pt.y - origin.y,
    });
  }

  function onPointerMove(e: ReactPointerEvent<SVGSVGElement>) {
    if (!dragState) return;
    const pt = toSvgCoords(e);
    const raw = {
      x: Math.max(40, pt.x - dragState.offsetX),
      y: Math.max(40, pt.y - dragState.offsetY),
    };
    const nextPos = snapToGrid ? snapPoint(raw, 20) : raw;
    if (dragState.kind === "state") {
      onMoveState(dragState.key, nextPos);
    } else {
      onMoveEntryPoint(dragState.key, nextPos);
    }
  }

  function endDrag() {
    if (isDraggingRef.current || dragState) {
      isDraggingRef.current = false;
      setDragState(null);
      onDragEnd?.();
    }
  }

  const transitionsByPair = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const tr of plan.transitions) {
      const key = `${tr.from}\0${tr.to}`;
      const list = groups.get(key) ?? [];
      list.push(tr.id);
      groups.set(key, list);
    }
    return groups;
  }, [plan.transitions]);

  return (
    <div className="ad-canvas-wrap">
      <div className="ad-plan-header">
        <span
          className="ad-plan-badge"
          style={{ borderColor: KIND_COLOR.plan }}
        >
          {plan.master ? "Master Plan" : "Plan"}: <strong>{plan.name}</strong>
        </span>
        {plan.pre ? (
          <span className="ad-cond-chip">
            pre:{" "}
            <code>
              {plan.pre.condition ?? plan.pre.expr ?? plan.pre.library}
            </code>
          </span>
        ) : null}
        {plan.runtime ? (
          <span className="ad-cond-chip">
            runtime:{" "}
            <code>
              {plan.runtime.condition ??
                plan.runtime.expr ??
                plan.runtime.library}
            </code>
          </span>
        ) : null}
        {plan.utilityThreshold !== undefined ? (
          <span className="ad-cond-chip">
            utility ≥ {plan.utilityThreshold}
          </span>
        ) : null}
      </div>

      <svg
        ref={svgRef}
        className="ad-canvas-svg"
        width={canvasBounds.width}
        height={canvasBounds.height}
        viewBox={`0 0 ${canvasBounds.width} ${canvasBounds.height}`}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerLeave={endDrag}
        onClick={() => onSelect({ kind: "plan", planName: plan.name })}
        role="img"
        aria-label={`Plan canvas for ${plan.name}`}
      >
        <defs>
          <marker
            id="ad-arrow"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
          </marker>
          <marker
            id="ad-arrow-selected"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b" />
          </marker>
          <pattern
            id="ad-grid"
            width="20"
            height="20"
            patternUnits="userSpaceOnUse"
          >
            <circle cx="1" cy="1" r="0.8" fill="#e2e8f0" />
          </pattern>
        </defs>

        <rect width="100%" height="100%" fill="url(#ad-grid)" />

        {/* Entry point -> initial state wires */}
        {plan.entryPoints.map((ep, idx) => {
          const epPos = ownGet(layout.entryPoints, ep.key) ?? {
            x: 80,
            y: 100 + idx * 140,
          };
          const stPos = ownGet(layout.states, ep.state);
          if (!stPos) return null;
          return (
            <line
              key={`ep-wire-${ep.key}`}
              x1={epPos.x + 62}
              y1={epPos.y}
              x2={stPos.x - STATE_RADIUS - 3}
              y2={stPos.y}
              stroke="#0ea5e9"
              strokeWidth={2}
              strokeDasharray="5 3"
              markerEnd="url(#ad-arrow)"
            />
          );
        })}

        {/* Transitions connecting state circle to state circle */}
        {plan.transitions.map((tr) => {
          const fromPos = ownGet(layout.states, tr.from);
          const toPos = ownGet(layout.states, tr.to);
          if (!fromPos || !toPos) return null;

          const isSelected =
            selection?.kind === "transition" &&
            selection.planName === plan.name &&
            selection.transitionId === tr.id;

          const samePair = transitionsByPair.get(`${tr.from}\0${tr.to}`) ?? [];
          const pairIndex = Math.max(0, samePair.indexOf(tr.id));
          const hasReverse =
            (transitionsByPair.get(`${tr.to}\0${tr.from}`)?.length ?? 0) > 0;
          const dx = toPos.x - fromPos.x;
          const dy = toPos.y - fromPos.y;
          const dist = Math.hypot(dx, dy) || 1;
          const ux = dx / dist;
          const uy = dy / dist;
          const nx = -uy;
          const ny = ux;

          const startX = fromPos.x + ux * (STATE_RADIUS + 2);
          const startY = fromPos.y + uy * (STATE_RADIUS + 2);
          const endX = toPos.x - ux * (STATE_RADIUS + 5);
          const endY = toPos.y - uy * (STATE_RADIUS + 5);

          const parallelSpread =
            samePair.length > 1
              ? (pairIndex - (samePair.length - 1) / 2) * 34
              : 0;
          const baseOffset = tr.from === tr.to ? 55 : hasReverse ? 34 : 0;
          const curveOffset = baseOffset + parallelSpread;
          const midX = (startX + endX) / 2 + nx * curveOffset;
          const midY = (startY + endY) / 2 + ny * curveOffset;

          const pathD =
            tr.from === tr.to
              ? `M ${fromPos.x} ${fromPos.y - STATE_RADIUS} C ${
                  fromPos.x - 50
                } ${fromPos.y - 80}, ${fromPos.x + 50} ${fromPos.y - 80}, ${
                  fromPos.x + 6
                } ${fromPos.y - STATE_RADIUS}`
              : `M ${startX} ${startY} Q ${midX} ${midY} ${endX} ${endY}`;

          const badgeX =
            tr.from === tr.to
              ? fromPos.x
              : 0.25 * startX + 0.5 * midX + 0.25 * endX;
          const badgeY =
            tr.from === tr.to
              ? fromPos.y - 68
              : 0.25 * startY + 0.5 * midY + 0.25 * endY;

          const labelText = tr.condition ?? (tr.expr ? "expr" : "cond");
          const inCount = Object.keys(tr.in).length;
          const badgeLabel =
            inCount > 0 ? `${labelText} ⇢${inCount}` : labelText;
          const badgeWidth = Math.max(66, badgeLabel.length * 6.5 + 16);
          const syncName = syncByTransitionId.get(tr.id);

          return (
            <g
              key={tr.id}
              className="ad-transition-group"
              onClick={(e) => {
                e.stopPropagation();
                onSelect({
                  kind: "transition",
                  planName: plan.name,
                  transitionId: tr.id,
                });
              }}
            >
              <path
                d={pathD}
                fill="none"
                stroke={isSelected ? "#f59e0b" : "#64748b"}
                strokeWidth={isSelected ? 2.6 : 1.8}
                markerEnd={
                  isSelected ? "url(#ad-arrow-selected)" : "url(#ad-arrow)"
                }
              />
              {syncName ? (
                <g transform={`translate(${badgeX}, ${badgeY - 19})`}>
                  <line
                    x1={-16}
                    y1={0}
                    x2={16}
                    y2={0}
                    stroke="#f97316"
                    strokeWidth={4}
                    strokeLinecap="round"
                  />
                  <text
                    x={0}
                    y={-6}
                    textAnchor="middle"
                    fontSize={10}
                    fontWeight={600}
                    fill="#ea580c"
                  >
                    {syncName}
                  </text>
                </g>
              ) : null}
              <g transform={`translate(${badgeX}, ${badgeY})`}>
                <rect
                  x={-badgeWidth / 2}
                  y={-11}
                  width={badgeWidth}
                  height={22}
                  rx={6}
                  fill="#fffbeb"
                  stroke={isSelected ? "#d97706" : "#f59e0b"}
                  strokeWidth={isSelected ? 2 : 1.2}
                />
                <text
                  x={0}
                  y={4}
                  textAnchor="middle"
                  fontSize={11}
                  fontWeight={500}
                  fill="#92400e"
                >
                  {badgeLabel}
                </text>
              </g>
            </g>
          );
        })}

        {/* Entry points (sky pills), keyed by occurrence-qualified ep.key */}
        {plan.entryPoints.map((ep, idx) => {
          const pos = ownGet(layout.entryPoints, ep.key) ?? {
            x: 80,
            y: 100 + idx * 140,
          };
          const maxLabel = ep.max >= ALICA_INT_MAX ? "∞" : String(ep.max);
          const text = `${ep.task} [${ep.min}..${maxLabel}]`;
          const isSelected =
            selection?.kind === "entryPoint" &&
            selection.planName === plan.name &&
            selection.index === idx;

          return (
            <g
              key={`ep-${ep.key}`}
              data-ep-key={ep.key}
              transform={`translate(${pos.x}, ${pos.y})`}
              className="ad-draggable"
              onPointerDown={(e) => startDrag(e, "entryPoint", ep.key, pos)}
              onClick={(e) => {
                e.stopPropagation();
                onSelect({
                  kind: "entryPoint",
                  planName: plan.name,
                  index: idx,
                });
              }}
            >
              <rect
                x={-62}
                y={-16}
                width={124}
                height={32}
                rx={16}
                fill="#f0f9ff"
                stroke="#0ea5e9"
                strokeWidth={isSelected ? 2.5 : 1.5}
              />
              <text
                x={0}
                y={4}
                textAnchor="middle"
                fontSize={11.5}
                fontWeight={600}
                fill="#0369a1"
              >
                {text}
              </text>
            </g>
          );
        })}

        {/* States (fixed circle + hanging child spine) */}
        {Object.values(plan.states).map((st) => {
          const pos = ownGet(layout.states, st.name) ?? { x: 300, y: 120 };
          const isSelected =
            selection?.kind === "state" &&
            selection.planName === plan.name &&
            selection.stateName === st.name;

          const fill =
            st.terminal === "success"
              ? "#22c55e"
              : st.terminal === "failure"
              ? "#ef4444"
              : "#1e293b";
          const activeAgents = liveByState.get(st.name) ?? [];

          const spineHeight =
            st.children.length > 0
              ? st.children.length * (CHILD_HEIGHT + CHILD_GAP) + 8
              : 0;

          return (
            <g key={st.name} transform={`translate(${pos.x}, ${pos.y})`}>
              {spineHeight > 0 ? (
                <line
                  x1={0}
                  y1={STATE_RADIUS}
                  x2={0}
                  y2={STATE_RADIUS + spineHeight}
                  stroke="#94a3b8"
                  strokeWidth={2}
                />
              ) : null}

              {activeAgents.length > 0 ? (
                <circle
                  cx={0}
                  cy={0}
                  r={STATE_RADIUS + 6}
                  fill="none"
                  stroke={activeAgents[0]?.colour ?? "#0ea5e9"}
                  strokeWidth={2.5}
                  strokeDasharray="4 2"
                />
              ) : null}

              <g
                className="ad-draggable"
                onPointerDown={(e) => startDrag(e, "state", st.name, pos)}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({
                    kind: "state",
                    planName: plan.name,
                    stateName: st.name,
                  });
                }}
              >
                <circle
                  cx={0}
                  cy={0}
                  r={STATE_RADIUS}
                  fill={fill}
                  stroke={isSelected ? "#2563eb" : "#ffffff"}
                  strokeWidth={isSelected ? 3.5 : 2}
                />
                <circle cx={0} cy={0} r={5} fill="#ffffff" />
                <text
                  x={0}
                  y={-STATE_RADIUS - 8}
                  textAnchor="middle"
                  fontSize={12.5}
                  fontWeight={600}
                  fill="#0f172a"
                >
                  {st.terminal === "success"
                    ? "Success"
                    : st.terminal === "failure"
                    ? "Failure"
                    : st.name}
                </text>
                {st.terminal ? (
                  <text
                    x={0}
                    y={-STATE_RADIUS - 22}
                    textAnchor="middle"
                    fontSize={10}
                    fill="#64748b"
                  >
                    {st.name}
                  </text>
                ) : null}
              </g>

              {activeAgents.map((agent, aIdx) => (
                <g
                  key={agent.agentId}
                  transform={`translate(${STATE_RADIUS + 8}, ${
                    -10 + aIdx * 16
                  })`}
                >
                  <rect
                    x={0}
                    y={-8}
                    width={Math.max(44, agent.agentName.length * 6 + 10)}
                    height={15}
                    rx={7}
                    fill="#ffffff"
                    stroke={agent.colour ?? "#0ea5e9"}
                    strokeWidth={1.5}
                  />
                  <text
                    x={5}
                    y={3}
                    fontSize={9.5}
                    fontWeight={600}
                    fill="#0f172a"
                  >
                    {agent.agentName}
                  </text>
                </g>
              ))}

              {st.children.map((child, cIdx) => {
                const target = resolveElementTarget(project, child.ref);
                const kind = target.kind;
                const color = KIND_COLOR[kind];
                const hasError = childHasMappingError(
                  project,
                  plan,
                  child.ref,
                  child.in,
                  child.out
                );
                const inCount = Object.keys(child.in).length;
                const outCount = Object.keys(child.out).length;
                const mappingText = [
                  inCount > 0 ? `⇢${inCount}` : "",
                  outCount > 0 ? `⇠${outCount}` : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                const rowY =
                  STATE_RADIUS + 10 + cIdx * (CHILD_HEIGHT + CHILD_GAP);
                const childSelected =
                  selection?.kind === "child" &&
                  selection.planName === plan.name &&
                  selection.stateName === st.name &&
                  selection.childIndex === cIdx;

                return (
                  <g
                    key={`${st.name}-child-${cIdx}`}
                    transform={`translate(${-CHILD_WIDTH / 2}, ${rowY})`}
                    className="ad-child-row"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect({
                        kind: "child",
                        planName: plan.name,
                        stateName: st.name,
                        childIndex: cIdx,
                      });
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (kind === "plan") {
                        onOpenPlan(target.name);
                      }
                    }}
                  >
                    <rect
                      x={0}
                      y={0}
                      width={CHILD_WIDTH}
                      height={CHILD_HEIGHT}
                      rx={6}
                      fill="#ffffff"
                      stroke={
                        hasError ? "#ef4444" : childSelected ? "#2563eb" : color
                      }
                      strokeWidth={childSelected || hasError ? 2 : 1.3}
                      strokeDasharray={
                        kind === "placeholder" ? "4 2" : undefined
                      }
                    />
                    <rect
                      x={0}
                      y={0}
                      width={6}
                      height={CHILD_HEIGHT}
                      rx={3}
                      fill={hasError ? "#ef4444" : color}
                    />
                    <text
                      x={13}
                      y={17}
                      fontSize={11.5}
                      fontWeight={600}
                      fill={hasError ? "#b91c1c" : "#0f172a"}
                    >
                      {child.ref}
                    </text>
                    {mappingText ? (
                      <text
                        x={CHILD_WIDTH - 8}
                        y={17}
                        textAnchor="end"
                        fontSize={10.5}
                        fill={hasError ? "#b91c1c" : "#475569"}
                      >
                        {mappingText}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
