/** The roles that run an agent; each names its adapter in config (`worker.agent`, `critic.agent`, `plan.agent`). */
export type AgentRole = 'plan' | 'worker' | 'critic';

/** What the loop keeps from one headless run: the result text, and the cost if the agent reported it. */
export interface AgentResult {
  text: string;
  costUsd: number | null;
  /** Set when the agent's own result says the run failed (whatever the exit code was); the text is the failure reason. */
  error?: string;
}

/** Everything an adapter needs to build one headless run. */
export interface AgentRunSpec {
  role: AgentRole;
  /** The prompt; fed to the agent as `input` of the built command. */
  brief: string;
  /** Model id; absent for a run that names none (the planner). */
  model?: string;
  /** Permission mode; absent for a run that names none (the planner). */
  permissionMode?: string;
  /** Process env the binary is looked up in (never the child env). */
  env: NodeJS.ProcessEnv;
}

/** A command ready to spawn: the caller supplies cwd and child env, runs it, and hands stdout to `parseResult`. */
export interface AgentCommand {
  bin: string;
  args: string[];
  input: string;
}

/** One agent the loop can drive headlessly. One adapter per agent, each in its own file. */
export interface AgentAdapter {
  /** The name config uses (`worker.agent: "<name>"`). */
  readonly name: string;
  /** The binary a run starts, honouring the adapter's override env var; doctor checks it is on PATH. */
  binFor(env: NodeJS.ProcessEnv): string;
  buildCommand(spec: AgentRunSpec): AgentCommand;
  /** Reads the agent's stdout. Output that is not the agent's structured result is returned whole as text, with no cost. */
  parseResult(stdout: string): AgentResult;
  /** Env var names the agent needs in the process env (presence only); doctor flags each one that is unset. */
  readonly requiredEnv?: readonly string[];
  /** Set by an adapter that cannot be told a model: config load fails with this message when a role on it sets one. */
  readonly modelSelectionError?: string;
  /** Canonical model id for an alias, when this adapter can resolve one; undefined when it cannot. */
  resolveModel?(model: string): string | undefined;
}
