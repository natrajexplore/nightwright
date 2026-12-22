/**
 * Everything a night needs, checked before it starts (SPEC section 10). The
 * night refuses to start when any check fails, and names each one. Every fact
 * comes from an exit code, a file or a sign-in status, never from a model.
 * No check prints a token or an account's personal details.
 */
import { join } from 'node:path';
import { MODEL_ENV, OMEGA_HOME_ENV, SONAR_PROJECT_ENV, TARGET_REPO_ENV, type NightConfig } from '../config/config.ts';
import { patientTarget } from '../examiner/targets.ts';
import type { CommandPort } from '../ports/command.ts';
import { DEFAULT_BRANCH_PREFIX, isDemoPrefix } from '../ticket/branch.ts';

/** The programs the crew runs: git and npm on the fork, gh for GitHub, Tirion for the workers, claude for the judging agents. */
export const TOOLS = ['git', 'gh', 'node', 'npm', 'tirion', 'claude'] as const;
export const MIN_NODE = [22, 18] as const;
/** Each server gets a clone with its own copy of the fork's node_modules (about 250 MB each); a night's evidence is small beside them. */
export const MIN_FREE_BYTES = 3 * 1024 ** 3;
export const CHECK_TIMEOUT_MS = 30_000;

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PreflightDeps {
  command: CommandPort;
  /** PATH and HOME only, for the tools. */
  toolEnv: Readonly<Record<string, string>>;
  /** The environment gh runs with. */
  ghEnv: Readonly<Record<string, string>>;
  /** The host's environment, to read settings (never printed). */
  hostEnv: Readonly<Record<string, string | undefined>>;
  /** Refuses, with the reason, unless the signed-in GitHub user owns the fork in NW_TARGET_REPO. */
  forgePreflight: (() => Promise<void>) | undefined;
  freeBytes: (path: string) => Promise<number>;
  exists: (path: string) => Promise<boolean>;
  /** Creates the folder if needed and says whether this process may write in it. */
  writableDir: (path: string) => Promise<boolean>;
  /** Throws unless the server's Newcomer tasks load. */
  loadTasks: (server: string) => Promise<unknown>;
  nodeVersion: string;
  /** The folder to run tool checks in. */
  cwd: string;
}

const pass = (name: string, detail: string): Check => ({ name, ok: true, detail });
const fail = (name: string, detail: string): Check => ({ name, ok: false, detail });

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.slice(0, 120) ?? '';
}

export function settingsCheck(config: NightConfig): Check[] {
  const missing = (Object.entries(MODEL_ENV) as [keyof typeof MODEL_ENV, string][]).filter(([field]) => config[field] === undefined).map(([, name]) => name);
  const models = missing.length === 0 ? pass('models', `Triage ${config.triageModel ?? ''}, Skeptic ${config.skepticModel ?? ''}, Newcomer ${config.newcomerModel ?? ''}`) : fail('models', `set ${missing.join(', ')}`);
  const repo = config.targetRepo === undefined ? fail('target repo', `set ${TARGET_REPO_ENV} to your fork, owner/name`) : pass('target repo', config.targetRepo);
  const sonar = config.sonarProject === undefined ? fail('gate', `set ${SONAR_PROJECT_ENV} to the fork's SonarQube Cloud project key`) : pass('gate', config.sonarProject);
  return [models, repo, sonar, prefixCheck(config), pass('state folder', `${config.stateDir} (ledger, checkpoints, git.json, forge.json)`)];
}

/** Which branches this night pushes to, so a demo night is never mistaken for the official one. */
function prefixCheck(config: NightConfig): Check {
  const prefix = config.branchPrefix ?? DEFAULT_BRANCH_PREFIX;
  const branches = `${prefix}/<server>`;
  if (!isDemoPrefix(prefix)) return pass('branch prefix', `${prefix}: the official night's branches, ${branches}`);
  return pass('branch prefix', `${prefix}: a demo night, on ${branches}, its pull requests titled [demo]; never ${DEFAULT_BRANCH_PREFIX}/<server>`);
}

export function nodeCheck(version: string): Check {
  const [major = 0, minor = 0] = version.replace(/^v/, '').split('.').map(Number);
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return ok ? pass('node version', version) : fail('node version', `${version}; Node ${MIN_NODE.join('.')} or later is needed`);
}

async function toolCheck(tool: string, deps: PreflightDeps): Promise<Check> {
  const result = await deps.command.run({ command: tool, args: ['--version'], cwd: deps.cwd, env: deps.toolEnv, timeoutMs: CHECK_TIMEOUT_MS });
  if (result.exitCode === 0) return pass(`tool ${tool}`, firstLine(result.stdout) || 'found');
  return fail(`tool ${tool}`, `\`${tool} --version\` failed (exit ${String(result.exitCode)}): ${firstLine(result.stderr) || 'not found on PATH'}`);
}

async function ghSignIn(deps: PreflightDeps): Promise<Check> {
  const result = await deps.command.run({ command: 'gh', args: ['auth', 'status', '--hostname', 'github.com'], cwd: deps.cwd, env: deps.ghEnv, timeoutMs: CHECK_TIMEOUT_MS });
  return result.exitCode === 0 ? pass('gh sign-in', 'signed in to github.com') : fail('gh sign-in', 'gh is not signed in to github.com: run `gh auth login`');
}

/** Only `loggedIn` and `authMethod` are read: the status also holds the account's email, which is never printed. */
async function claudeSignIn(deps: PreflightDeps): Promise<Check> {
  const result = await deps.command.run({ command: 'claude', args: ['auth', 'status', '--json'], cwd: deps.cwd, env: deps.toolEnv, timeoutMs: CHECK_TIMEOUT_MS });
  let status: { loggedIn?: unknown; authMethod?: unknown } = {};
  try {
    status = JSON.parse(result.stdout) as typeof status;
  } catch {
    status = {};
  }
  if (result.exitCode === 0 && status.loggedIn === true) return pass('Claude sign-in', `signed in (${typeof status.authMethod === 'string' ? status.authMethod : 'unknown method'})`);
  return fail('Claude sign-in', 'the claude CLI is not signed in: run `claude auth login`');
}

async function forkCheck(deps: PreflightDeps): Promise<Check> {
  if (deps.forgePreflight === undefined) return fail('fork ownership', `set ${TARGET_REPO_ENV}`);
  try {
    await deps.forgePreflight();
    return pass('fork ownership', 'the signed-in GitHub user owns the fork and may push to it');
  } catch (error) {
    return fail('fork ownership', message(error));
  }
}

async function omegaHomeCheck(config: NightConfig, deps: PreflightDeps): Promise<Check> {
  const set = deps.hostEnv[OMEGA_HOME_ENV]?.trim();
  if (set && set !== config.omegaHome) {
    return fail('OMEGA_HOME', `${OMEGA_HOME_ENV} is set to ${set}, but the night keeps its Omega store key in ${config.omegaHome}; unset it or set it to that folder`);
  }
  if (!(await deps.writableDir(config.omegaHome))) return fail('OMEGA_HOME', `${config.omegaHome} cannot be created or written`);
  return pass('OMEGA_HOME', config.omegaHome);
}

async function diskCheck(name: string, path: string, deps: PreflightDeps): Promise<Check> {
  try {
    const free = await deps.freeBytes(path);
    const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
    if (free >= MIN_FREE_BYTES) return pass(name, `${gib(free)} free at ${path}`);
    return fail(name, `only ${gib(free)} free at ${path}; ${gib(MIN_FREE_BYTES)} is needed`);
  } catch (error) {
    return fail(name, `cannot read the free space at ${path}: ${message(error)}`);
  }
}

async function targetCheck(config: NightConfig, deps: PreflightDeps): Promise<Check> {
  const result = await deps.command.run({ command: 'git', args: ['rev-parse', '--verify', 'HEAD'], cwd: config.targetDir, env: deps.toolEnv, timeoutMs: CHECK_TIMEOUT_MS });
  return result.exitCode === 0 ? pass('target checkout', `${config.targetDir} at ${result.stdout.trim().slice(0, 12)}`) : fail('target checkout', `${config.targetDir} is not a git checkout with a commit`);
}

async function patientCheck(server: string, config: NightConfig, deps: PreflightDeps): Promise<Check> {
  const name = `patient ${server}`;
  const target = patientTarget(server, config.targetDir);
  if (target === undefined) return fail(name, `no examination target for ${server}`);
  const entry = target.args[0] ?? '';
  if (!(await deps.exists(entry))) return fail(name, `${entry} is missing: build the server in the target checkout first`);
  try {
    await deps.loadTasks(server);
  } catch (error) {
    return fail(name, `its Newcomer tasks do not load: ${message(error)}`);
  }
  return pass(name, `built, with Newcomer tasks`);
}

/** Every check, in order. The night starts only when all of them pass. */
export async function preflight(config: NightConfig, servers: readonly string[], deps: PreflightDeps): Promise<Check[]> {
  const checks: Check[] = [...settingsCheck(config), nodeCheck(deps.nodeVersion)];
  for (const tool of TOOLS) checks.push(await toolCheck(tool, deps));
  checks.push(await ghSignIn(deps), await claudeSignIn(deps), await forkCheck(deps), await omegaHomeCheck(config, deps));
  checks.push(await diskCheck('disk (state, worktrees, runs)', join(config.stateDir, '..'), deps), await diskCheck('disk (target)', config.targetDir, deps));
  checks.push(await targetCheck(config, deps));
  for (const server of servers) checks.push(await patientCheck(server, config, deps));
  return checks;
}

export function renderChecks(checks: readonly Check[]): string {
  const width = Math.max(...checks.map((check) => check.name.length), 0) + 2;
  return `${checks.map((check) => `  ${check.ok ? 'ok  ' : 'FAIL'}  ${check.name.padEnd(width)}${check.detail}`).join('\n')}\n`;
}
