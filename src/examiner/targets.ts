/**
 * The servers `npm run examine` knows: our own fixtures, and patients from the
 * target fork. A target lists the only upstream hosts it may call, and which
 * environment variables carry its tokens; those always get marked fakes.
 *
 * Every patient is a workspace of the fork, built with
 * `npm run build --workspace src/<name>` and started as
 * `node src/<name>/dist/index.js`. Its hosts are those of its fake API in
 * src/upstream/apis/ (slack has none and gets the generic replies).
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGET_DIR_ENV } from '../config/config.ts';
import { BRAVE_SEARCH_API, EVERART_API, GITHUB_API, GITLAB_API, GOOGLE_MAPS_API } from '../upstream/apis/index.ts';
import type { ProbeLimits } from './types.ts';

export interface ExamTarget {
  name: string;
  command: string;
  args: readonly string[];
  cwd?: string;
  /** Non-secret settings. */
  env: Readonly<Record<string, string>>;
  /** Token variables, each mapped to the prefix its fake token starts with. */
  secretEnv: Readonly<Record<string, string>>;
  upstreamHosts: readonly string[];
  /** Probe limits this server needs, over the defaults. */
  limits?: Partial<ProbeLimits>;
}

/** Where the target fork (servers-archived) is checked out and built. */
export const FORK_DIR_ENV = TARGET_DIR_ENV;

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const FIXTURE_HOST = 'api.fixture.test';

function fixture(name: string, file: string): ExamTarget {
  return {
    name,
    command: process.execPath,
    args: [join(REPO_ROOT, 'test', 'fixtures', 'servers', file)],
    env: { FIXTURE_UPSTREAM_TIMEOUT_MS: '5000' },
    secretEnv: { FIXTURE_API_TOKEN: 'fx-' },
    upstreamHosts: [FIXTURE_HOST],
  };
}

export const FIXTURE_NAMES = ['fixture-healthy', 'fixture-hang', 'fixture-leaky'] as const;
/** SPEC section 1, in order. */
export const PATIENT_NAMES = ['slack', 'gitlab', 'github', 'google-maps', 'brave-search', 'everart'] as const;
export type PatientName = (typeof PATIENT_NAMES)[number];

type PatientSpec = Pick<ExamTarget, 'env' | 'secretEnv' | 'upstreamHosts' | 'limits'>;

/**
 * brave-search refuses, itself, a second request within one second, without
 * calling the API. The gap keeps every probe call reaching the fake upstream.
 */
export const BRAVE_CALL_GAP_MS = 1_100;

const PATIENTS: Readonly<Record<PatientName, PatientSpec>> = {
  slack: { env: { SLACK_TEAM_ID: 'T00000000' }, secretEnv: { SLACK_BOT_TOKEN: 'xoxb-' }, upstreamHosts: ['slack.com'] },
  // Set to GitLab's own default, so a value in our environment can never point it elsewhere.
  gitlab: { env: { GITLAB_API_URL: 'https://gitlab.com/api/v4' }, secretEnv: { GITLAB_PERSONAL_ACCESS_TOKEN: 'glpat-' }, upstreamHosts: GITLAB_API.hosts },
  github: { env: {}, secretEnv: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_' }, upstreamHosts: GITHUB_API.hosts },
  'google-maps': { env: {}, secretEnv: { GOOGLE_MAPS_API_KEY: 'AIza' }, upstreamHosts: GOOGLE_MAPS_API.hosts },
  'brave-search': { env: {}, secretEnv: { BRAVE_API_KEY: 'BSA' }, upstreamHosts: BRAVE_SEARCH_API.hosts, limits: { callGapMs: BRAVE_CALL_GAP_MS } },
  everart: { env: {}, secretEnv: { EVERART_API_KEY: 'everart-' }, upstreamHosts: EVERART_API.hosts },
};

function isPatient(name: string): name is PatientName {
  return (PATIENT_NAMES as readonly string[]).includes(name);
}

function patient(name: PatientName, checkoutDir: string): ExamTarget {
  return { name, command: process.execPath, args: [join(checkoutDir, 'src', name, 'dist', 'index.js')], ...PATIENTS[name] };
}

/** A patient from the target fork, built in `checkoutDir`: the fork itself or a ticket's worktree. */
export function patientTarget(name: string, checkoutDir: string): ExamTarget | undefined {
  return isPatient(name) ? patient(name, checkoutDir) : undefined;
}

export type TargetLookup = { ok: true; target: ExamTarget } | { ok: false; error: string };

const FIXTURE_FILES: Readonly<Record<(typeof FIXTURE_NAMES)[number], string>> = {
  'fixture-healthy': 'healthy.ts',
  'fixture-hang': 'hang.ts',
  'fixture-leaky': 'leaky.ts',
};

export function findTarget(name: string, env: Readonly<Record<string, string | undefined>>): TargetLookup {
  if (Object.hasOwn(FIXTURE_FILES, name)) return { ok: true, target: fixture(name, FIXTURE_FILES[name as keyof typeof FIXTURE_FILES]) };
  if (!isPatient(name)) {
    return { ok: false, error: `unknown server '${name}'. Known: ${[...FIXTURE_NAMES, ...PATIENT_NAMES].join(', ')}` };
  }
  const forkDir = env[FORK_DIR_ENV];
  if (!forkDir) return { ok: false, error: `set ${FORK_DIR_ENV} to the built checkout of the target fork` };
  return { ok: true, target: patient(name, forkDir) };
}
