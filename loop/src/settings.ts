import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { agentNames, getAgent } from './agents/index.js';
import { CONFIG_DEFAULTS as D, MERGE_MODES, PERMISSION_MODES } from './config.js';

const repoSchema = z.strictObject({
  path: z.string().min(1),
  main: z.string().min(1).default(D.repoMain),
  remote: z.string().min(1).default(D.repoRemote),
  gate: z.string().min(1),
  gateTimeoutMinutes: z.number().positive().default(D.gateTimeoutMinutes),
});

const permissionMode = (key: string) =>
  z.enum(PERMISSION_MODES, {
    errorMap: (issue, ctx) =>
      issue.code === 'invalid_enum_value'
        ? { message: `${key}: "${String(issue.received)}" is not supported (expected one of ${PERMISSION_MODES.join(', ')})` }
        : { message: ctx.defaultError },
  });
const mergeMode = z.enum(MERGE_MODES, {
  errorMap: (issue, ctx) =>
    issue.code === 'invalid_enum_value'
      ? { message: `merge.mode: "${String(issue.received)}" is not supported (expected ${MERGE_MODES.join(' or ')})` }
      : { message: ctx.defaultError },
});

/** An agent adapter name, checked against the registry when the config is loaded. */
const agentName = (key: string) =>
  z
    .string()
    .min(1)
    .refine((n) => getAgent(n) !== undefined, (n) => ({ message: `${key}: unknown agent "${n}" (known adapters: ${agentNames().join(', ')})` }));

/**
 * Whether the worker and the critic are the same (agent, model). Different agents always differ; on one
 * agent the model ids are compared after the adapter resolves any alias it knows.
 */
export function sameAgentAndModel(worker: { agent: string; model?: string }, critic: { agent: string; model?: string }): boolean {
  if (worker.agent !== critic.agent) return false;
  const resolve = (m: string | undefined): string | undefined => m === undefined ? m : getAgent(worker.agent)?.resolveModel?.(m) ?? m;
  return resolve(worker.model) === resolve(critic.model);
}

const posInt = z.number().int().positive();

/** Schema for mandrel-loop.config.json. */
export const configSchema = z
  .object({
    mandrel: z.strictObject({
      url: z.string().url(),
      project: z.string().min(1),
      tokenEnv: z.string().min(1).default(D.tokenEnv),
      actor: z.string().min(1).default(D.actor),
    }),
    repos: z.record(z.string().min(1), repoSchema).default({}),
    models: z.strictObject({ worker: z.string().min(1).optional(), critic: z.string().min(1).optional() }),
    lanes: posInt.default(D.lanes),
    tickSeconds: posInt.default(D.tickSeconds),
    merge: z.strictObject({ mode: mergeMode.default(D.mergeMode), push: z.boolean().default(D.mergePush) }).default({}),
    plan: z.strictObject({ agent: agentName('plan.agent').default(D.agent) }).default({}),
    worker: z
      .strictObject({
        enabled: z.boolean().default(D.workerEnabled),
        agent: agentName('worker.agent').default(D.agent),
        timeoutMinutes: z.number().positive().default(D.workerTimeoutMinutes),
        maxAttempts: posInt.default(D.workerMaxAttempts),
        permissionMode: permissionMode('worker.permissionMode').default(D.workerPermissionMode),
        allowRoot: z.boolean().default(D.workerAllowRoot),
      })
      .default({}),
    critic: z
      .strictObject({
        agent: agentName('critic.agent').default(D.agent),
        maxAttempts: posInt.default(D.criticMaxAttempts),
        permissionMode: permissionMode('critic.permissionMode').default(D.criticPermissionMode),
        allowSameModel: z.boolean().default(D.criticAllowSameModel),
      })
      .default({}),
    workdir: z.string().min(1).optional(),
    notify: z.strictObject({ webhookUrlEnv: z.string().min(1).optional() }).default({}),
  })
  .strict()
  .superRefine((c, ctx) => {
    for (const role of ['worker', 'critic'] as const) {
      const adapter = getAgent(c[role].agent);
      if (!adapter) continue;
      if (c.models[role] === undefined && adapter.modelSelectionError === undefined) {
        ctx.addIssue({ code: 'custom', path: ['models', role], message: `models.${role} is required for agent "${adapter.name}"` });
      } else if (c.models[role] !== undefined && adapter.modelSelectionError !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['models', role], message: `models.${role}: ${adapter.modelSelectionError}` });
      }
    }
    if (
      !c.critic.allowSameModel &&
      sameAgentAndModel({ agent: c.worker.agent, model: c.models.worker }, { agent: c.critic.agent, model: c.models.critic })
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['critic', 'allowSameModel'],
        message:
          'worker and critic are the same agent and model (models.worker, models.critic); use another model or agent (an agent that cannot take a model, like amp, differs from claude by agent alone), or set critic.allowSameModel to permit it',
      });
    }
  });

export type LoopConfig = z.infer<typeof configSchema>;

export class ConfigError extends Error {}

export interface LoadOptions {
  home?: string;
}

/** Parses config text; repo paths and the default workdir are resolved against `configDir` / `home`. */
export function parseConfig(text: string, configDir: string, opts: LoadOptions = {}): LoopConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`config is not valid JSON: ${(e as Error).message}`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => {
      const key = i.path.join('.');
      return !key || i.message.startsWith(key) ? i.message : `${key}: ${i.message}`;
    });
    throw new ConfigError(`invalid config:\n  ${lines.join('\n  ')}`);
  }
  const c = parsed.data;
  const repos = Object.fromEntries(
    Object.entries(c.repos).map(([tag, r]) => [tag, { ...r, path: resolve(configDir, r.path) }]),
  );
  const workdir = c.workdir
    ? isAbsolute(c.workdir)
      ? c.workdir
      : resolve(configDir, c.workdir)
    : join(opts.home ?? homedir(), D.workdirName);
  return { ...c, repos, workdir };
}

/** Reads and validates the config file. */
export function loadConfig(file: string, opts: LoadOptions = {}): LoopConfig {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`cannot read config ${file}: ${(e as Error).message}`);
  }
  return parseConfig(text, dirname(resolve(file)), opts);
}
