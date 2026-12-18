/**
 * The servers `npm run examine` knows: our own fixtures, and patients from the
 * target fork. A target lists the only upstream hosts it may call, and which
 * environment variables carry its tokens; those always get marked fakes.
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGET_DIR_ENV } from '../config/config.ts';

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

function slack(forkDir: string): ExamTarget {
  return {
    name: 'slack',
    command: process.execPath,
    args: [join(forkDir, 'src', 'slack', 'dist', 'index.js')],
    env: { SLACK_TEAM_ID: 'T00000000' },
    secretEnv: { SLACK_BOT_TOKEN: 'xoxb-' },
    upstreamHosts: ['slack.com'],
  };
}

export const FIXTURE_NAMES = ['fixture-healthy', 'fixture-hang', 'fixture-leaky'] as const;
export const PATIENT_NAMES = ['slack'] as const;

/** A patient from the target fork, built in `checkoutDir`: the fork itself or a ticket's worktree. */
export function patientTarget(name: string, checkoutDir: string): ExamTarget | undefined {
  return name === 'slack' ? slack(checkoutDir) : undefined;
}

export type TargetLookup = { ok: true; target: ExamTarget } | { ok: false; error: string };

export function findTarget(name: string, env: Readonly<Record<string, string | undefined>>): TargetLookup {
  switch (name) {
    case 'fixture-healthy':
      return { ok: true, target: fixture(name, 'healthy.ts') };
    case 'fixture-hang':
      return { ok: true, target: fixture(name, 'hang.ts') };
    case 'fixture-leaky':
      return { ok: true, target: fixture(name, 'leaky.ts') };
    case 'slack': {
      const forkDir = env[FORK_DIR_ENV];
      if (!forkDir) return { ok: false, error: `set ${FORK_DIR_ENV} to the built checkout of the target fork` };
      return { ok: true, target: slack(forkDir) };
    }
    default:
      return { ok: false, error: `unknown server '${name}'. Known: ${[...FIXTURE_NAMES, ...PATIENT_NAMES].join(', ')}` };
  }
}
