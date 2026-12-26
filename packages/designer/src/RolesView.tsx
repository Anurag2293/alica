import { useState } from "react";

import { type AlicaProject, ownGet, resolveTaskName } from "./model.js";

export interface RolesViewProps {
  project: AlicaProject;
  currentPlanName: string;
  readOnly?: boolean;
  onUpdatePriority: (
    roleName: string,
    taskName: string,
    priority: number
  ) => void;
}

export function RolesView({
  project,
  currentPlanName,
  readOnly = false,
  onUpdatePriority,
}: RolesViewProps) {
  const [filterToPlan, setFilterToPlan] = useState(false);
  const currentPlan = ownGet(project.plans, currentPlanName);
  const planTasks = new Set(
    (currentPlan?.entryPoints ?? []).map(
      (ep) => resolveTaskName(project, ep.task) ?? ep.task
    )
  );
  const tasks = filterToPlan
    ? project.tasks.filter((t) => planTasks.has(t))
    : project.tasks;
  const roles = Object.values(project.roles);

  return (
    <div className="pd-roles">
      <div className="pd-roles-bar">
        <h3>
          Role × Task Priorities (<code>{project.roleSetName}</code>)
        </h3>
        <label className="pd-checkbox">
          <input
            type="checkbox"
            checked={filterToPlan}
            onChange={(e) => setFilterToPlan(e.target.checked)}
          />
          Only tasks in {currentPlanName}
        </label>
      </div>

      {roles.length === 0 || tasks.length === 0 ? (
        <p className="pd-muted">No roles or tasks to display.</p>
      ) : (
        <table className="pd-roles-table">
          <thead>
            <tr>
              <th>Role</th>
              {tasks.map((task) => (
                <th key={task}>{task}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {roles.map((role) => (
              <tr key={role.name}>
                <td>
                  <span className="pd-role-dot" />
                  <strong>{role.name}</strong>
                </td>
                {tasks.map((task) => {
                  // Match alicaplan semantics: when both qualified and bare keys
                  // resolve to the same task, the last entry in priorities wins.
                  let val: number | undefined;
                  for (const [prioKey, prioVal] of Object.entries(
                    role.priorities
                  )) {
                    if (
                      prioKey === task ||
                      resolveTaskName(project, prioKey) === task
                    ) {
                      val = prioVal;
                    }
                  }
                  const displayVal = val ?? project.defaultPriority;
                  return (
                    <td key={task}>
                      {readOnly ? (
                        <span className="pd-mono">{displayVal.toFixed(2)}</span>
                      ) : (
                        <input
                          type="number"
                          className="pd-prio-input"
                          min={0}
                          max={1}
                          step={0.05}
                          value={displayVal}
                          aria-label={`${role.name} priority for ${task}`}
                          onChange={(e) => {
                            const next = Number(e.target.value);
                            if (Number.isFinite(next)) {
                              onUpdatePriority(role.name, task, next);
                            }
                          }}
                        />
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
