/**
 * The project operations the switch machinery drives. handlers/project.ts owns the
 * implementation and registers it here at module load, so services/projectSwitchValidator.ts
 * never imports the handler layer above it.
 */
import type { ProjectInfo } from '../types/project.js';

export interface ProjectSwitchPort {
  // PROJECT-SCOPE: rung3 — the port declares the binding-blind accessor the switch machinery drives.
  getInteractiveProjectId(): Promise<string | null>;
  // PROJECT-SCOPE: rung3 — the port declares the binding-blind record accessor the switch machinery drives.
  getInteractiveProject(): Promise<ProjectInfo | null>;
  resolveProject(identifier: string): Promise<ProjectInfo | null>;
  getProject(identifier: string, includeArchived?: boolean): Promise<ProjectInfo | null>;
  switchProject(identifier: string, sessionId: string): Promise<ProjectInfo>;
}

let port: ProjectSwitchPort | undefined;

export function registerProjectSwitchPort(p: ProjectSwitchPort): void {
  port = p;
}

export async function getProjectHandler(): Promise<ProjectSwitchPort> {
  if (!port) {
    throw new Error('project switch port is not registered: handlers/project.ts must be loaded before a switch runs');
  }
  return port;
}
