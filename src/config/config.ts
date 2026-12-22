/**
 * The night's configuration, from environment variables only (AGENTS.md: no
 * secrets in files). Every path the crew writes is fixed here, so a restart
 * after a crash finds what the run before it saved.
 *
 * - `NW_TARGET_DIR`: the checkout of the target fork. Required.
 * - `NW_TARGET_REPO`: the fork on GitHub, `owner/name`. Only the Gatekeeper's
 *   push reads it; never a `modelcontextprotocol/*` repository.
 * - `NW_SONAR_PROJECT`: the fork's SonarQube Cloud project key, for the gate.
 *   `SONAR_TOKEN` (read only by the gate port) is needed for a private project.
 *
 * - `NW_BRANCH_PREFIX`: the prefix of each server's branch on the fork,
 *   `<prefix>/<server>`. Default `nw`, the official night's branches. Any other
 *   prefix (`^[a-z][a-z0-9-]{0,15}$`) makes a demo night: its own branches,
 *   push leases and pull requests, titled `[demo] ...`. Anything else refuses.
 *
 * - `NW_TRIAGE_MODEL`, `NW_SKEPTIC_MODEL`, `NW_NEWCOMER_MODEL`: the model each
 *   judging agent runs on, as `<route>:<model>` (see `src/agents/model-route.ts`),
 *   such as `claude-cli:opus`. An agent whose model is not set is not built.
 *
 * Omega keeps the key that encrypts its file stores (the Tirion session store
 * among them) in `$OMEGA_HOME/store.key`, else `~/.omega/store.key`. The night
 * pins `OMEGA_HOME` to `state/omega/`, so a restarted run opens the sessions
 * the crashed one saved. `state/` is never committed.
 */
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseModelRoute } from '../agents/model-route.ts';
import { DEFAULT_BRANCH_PREFIX, isBranchPrefix } from '../ticket/branch.ts';

export const TARGET_DIR_ENV = 'NW_TARGET_DIR';
export const TARGET_REPO_ENV = 'NW_TARGET_REPO';
export const SONAR_PROJECT_ENV = 'NW_SONAR_PROJECT';
export const BRANCH_PREFIX_ENV = 'NW_BRANCH_PREFIX';
export const OMEGA_HOME_ENV = 'OMEGA_HOME';

/** The model string of each judging agent, by its config field. */
export const MODEL_ENV = { triageModel: 'NW_TRIAGE_MODEL', skepticModel: 'NW_SKEPTIC_MODEL', newcomerModel: 'NW_NEWCOMER_MODEL' } as const;

export type AgentModels = Partial<Record<keyof typeof MODEL_ENV, string>>;

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export interface NightConfig {
  /** The checkout of the target fork. */
  targetDir: string;
  /** `owner/name` of the fork on GitHub, when set. */
  targetRepo?: string;
  /** The fork's SonarQube Cloud project key, when set. */
  sonarProject?: string;
  /** The prefix of each server's branch, `<prefix>/<server>`. `loadConfig` always sets it; missing means `nw`. */
  branchPrefix?: string;
  /** Ledger, run lock, checkpoints, git bookkeeping and the Omega home. Ignored by git. */
  stateDir: string;
  /** Omega's home: its store key lives here. Inside `stateDir`. */
  omegaHome: string;
  /** Tirion's supervisor sessions, kept by Omega's `FileSubagentSessionStore`. */
  sessionStorePath: string;
  /** One clone of the fork per server. Ignored by git. */
  worktreesDir: string;
  /** `runs/<night>/`: the event log and each ticket's evidence. */
  runsDir: string;
  /** The Prover and Surgeon prompt templates. */
  promptsDir: string;
  /** Triage's model string, when set. */
  triageModel?: string;
  /** The Skeptic's model string, when set. */
  skepticModel?: string;
  /** The Newcomer's model string, when set. */
  newcomerModel?: string;
}

export type ConfigResult = { ok: true; config: NightConfig } | { ok: false; error: string };

type Env = Readonly<Record<string, string | undefined>>;

const PROTECTED_OWNER = 'modelcontextprotocol/';

function targetRepo(env: Env): { ok: true; repo?: string } | { ok: false; error: string } {
  const repo = env[TARGET_REPO_ENV]?.trim();
  if (!repo) return { ok: true };
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { ok: false, error: `${TARGET_REPO_ENV} must be owner/name, not ${repo}` };
  if (repo.toLowerCase().startsWith(PROTECTED_OWNER)) {
    return { ok: false, error: `${TARGET_REPO_ENV} names ${repo}; the crew never works on a modelcontextprotocol repository` };
  }
  return { ok: true, repo };
}

function branchPrefix(env: Env): { ok: true; prefix: string } | { ok: false; error: string } {
  const prefix = env[BRANCH_PREFIX_ENV]?.trim();
  if (!prefix) return { ok: true, prefix: DEFAULT_BRANCH_PREFIX };
  if (!isBranchPrefix(prefix)) {
    return { ok: false, error: `${BRANCH_PREFIX_ENV} must match ^[a-z][a-z0-9-]{0,15}$ (a lower-case word, such as demo), not ${JSON.stringify(prefix)}` };
  }
  return { ok: true, prefix };
}

/** The model strings that are set, each checked to be a known route. */
export function agentModels(env: Env): { ok: true; models: AgentModels } | { ok: false; error: string } {
  const models: AgentModels = {};
  for (const [field, name] of Object.entries(MODEL_ENV) as [keyof typeof MODEL_ENV, string][]) {
    const text = env[name]?.trim();
    if (!text) continue;
    const parsed = parseModelRoute(text);
    if (!parsed.ok) return { ok: false, error: `${name}: ${parsed.error}` };
    models[field] = parsed.route.id;
  }
  return { ok: true, models };
}

export function loadConfig(env: Env, root: string = REPO_ROOT): ConfigResult {
  const target = env[TARGET_DIR_ENV]?.trim();
  if (!target) return { ok: false, error: `set ${TARGET_DIR_ENV} to the checkout of the target fork` };
  if (!isAbsolute(target)) return { ok: false, error: `${TARGET_DIR_ENV} must be an absolute path, not ${target}` };
  const repo = targetRepo(env);
  if (!repo.ok) return repo;
  const sonarProject = env[SONAR_PROJECT_ENV]?.trim();
  if (sonarProject && !/^[\w.:-]+$/.test(sonarProject)) return { ok: false, error: `${SONAR_PROJECT_ENV} is not a SonarQube project key: ${sonarProject}` };
  const prefix = branchPrefix(env);
  if (!prefix.ok) return prefix;
  const models = agentModels(env);
  if (!models.ok) return models;
  const stateDir = join(root, 'state');
  const config: NightConfig = {
    targetDir: resolve(target),
    stateDir,
    omegaHome: join(stateDir, 'omega'),
    sessionStorePath: join(stateDir, 'tirion-sessions.json'),
    worktreesDir: join(root, 'worktrees'),
    runsDir: join(root, 'runs'),
    promptsDir: join(root, 'prompts'),
    ...(repo.repo === undefined ? {} : { targetRepo: repo.repo }),
    ...(sonarProject ? { sonarProject } : {}),
    branchPrefix: prefix.prefix,
    ...models.models,
  };
  return { ok: true, config };
}

/**
 * Points Omega at the night's own home before any store opens. Omega reads
 * `OMEGA_HOME` from the environment at each store call, so this must run
 * first, in the orchestrator's own process.
 */
export function applyOmegaHome(config: Pick<NightConfig, 'omegaHome'>, env: Record<string, string | undefined> = process.env): void {
  env[OMEGA_HOME_ENV] = config.omegaHome;
}
