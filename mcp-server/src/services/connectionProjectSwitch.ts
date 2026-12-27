/**
 * connectionProjectSwitch — which project a connection last moved to with an explicit
 * `project_switch`.
 *
 * WHY: before this, a switch re-pinned the connection's ONE session row to the new project
 *, so a connection that had worked in A and moved to B dragged its A session —
 * with all its history — into B, and the A↔B round trip could never find "its A session".
 * Now a switch leaves a session that has content where it is, and the session resolvers
 * (SessionLifecycleService) filter by this project: they resume the connection's open
 * session IN that project, or mint one there. The bound-connection filter always
 * wins over this; a connection that never switched has no entry → no filter, exactly as before.
 *
 * Dependency-free on purpose (read by the session lifecycle, written by the project handler —
 * importing either from the other would be a cycle). In-memory, and cleared by
 * clearConnectionProjectSwitch.
 */
const switched = new Map<string, string>();

export function recordConnectionProjectSwitch(connectionId: string, projectId: string): void {
  switched.set(connectionId, projectId);
}

export function connectionSwitchedProject(connectionId: string | undefined): string | null {
  return connectionId ? (switched.get(connectionId) ?? null) : null;
}

export function clearConnectionProjectSwitch(connectionId?: string): void {
  if (connectionId === undefined) switched.clear();
  else switched.delete(connectionId);
}
