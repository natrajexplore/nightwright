/**
 * A stand-in for the `gh` program, for tests; a `gh` shell script on PATH runs
 * it with node. It answers the REST calls the GitHub port makes (`gh api`)
 * from a JSON state file and logs every call with its stdin. Like gh 2.46,
 * every `gh pr` command fails with GitHub's GraphQL error about Projects
 * (classic). With `STAND_IN_GH_FAIL=1`, every call fails with that error.
 *
 * - `STAND_IN_GH_STATE`: `{ login, push, pulls: [...] }`, read and written.
 * - `STAND_IN_GH_LOG`: one JSON line per call, `{ args, input }`.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { PROJECTS_CLASSIC_ERROR } from './gh-errors.ts';

interface Pull {
  number: number;
  state: string;
  draft: boolean;
  title: string;
  body: string | null;
  head: { ref: string; repo: { full_name: string } };
  base: { ref: string };
}

interface State {
  login: string;
  push: boolean;
  repo: string;
  pulls: Pull[];
}

interface Call {
  method: string;
  path: string;
  input: string;
}

type Answer = { ok: true; value: unknown } | { ok: false; error: string };

const VALUED = new Set(['--method', '-X', '-H', '--header', '--input']);

function parse(args: readonly string[], input: string): Call {
  let method = 'GET';
  let path = '';
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (VALUED.has(arg)) {
      if (arg === '--method' || arg === '-X') method = args[i + 1] ?? method;
      i += 1;
    } else if (!arg.startsWith('-') && path === '') {
      path = arg;
    }
  }
  return { method, path, input };
}

function listPulls(state: State, query: URLSearchParams): Pull[] {
  return state.pulls.filter(
    (pull) =>
      pull.state === (query.get('state') ?? 'open') &&
      `${pull.head.repo.full_name.split('/')[0] ?? ''}:${pull.head.ref}` === query.get('head') &&
      pull.base.ref === (query.get('base') ?? pull.base.ref),
  );
}

function createPull(state: State, input: string): Pull {
  const body = JSON.parse(input) as { title: string; head: string; base: string; body: string; draft: boolean };
  const pull: Pull = {
    number: state.pulls.length + 1,
    state: 'open',
    draft: body.draft,
    title: body.title,
    body: body.body,
    head: { ref: body.head, repo: { full_name: state.repo } },
    base: { ref: body.base },
  };
  state.pulls.push(pull);
  return pull;
}

function onePull(state: State, call: Call, number: number): Answer {
  const pull = state.pulls.find((entry) => entry.number === number);
  if (pull === undefined) return { ok: false, error: 'gh: Not Found (HTTP 404)' };
  if (call.method === 'PATCH') pull.body = (JSON.parse(call.input) as { body: string }).body;
  return { ok: true, value: pull };
}

function answer(state: State, call: Call): Answer {
  const [path = '', search = ''] = call.path.split('?');
  const pulls = `repos/${state.repo}/pulls`;
  if (path.includes('{')) return { ok: false, error: `the stand-in refuses gh's placeholders: ${path}` };
  if (call.method === 'GET' && path === 'user') return { ok: true, value: { login: state.login } };
  if (call.method === 'GET' && path === `repos/${state.repo}`) return { ok: true, value: { full_name: state.repo, permissions: { push: state.push } } };
  if (call.method === 'GET' && path === pulls) return { ok: true, value: listPulls(state, new URLSearchParams(search)) };
  if (call.method === 'POST' && path === pulls) return { ok: true, value: createPull(state, call.input) };
  const number = path.startsWith(`${pulls}/`) ? Number(path.slice(pulls.length + 1)) : Number.NaN;
  if (Number.isInteger(number)) return onePull(state, call, number);
  return { ok: false, error: `gh: Not Found (HTTP 404): ${call.method} ${path}` };
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const args = process.argv.slice(2);
const input = readFileSync(0, 'utf8');
appendFileSync(process.env['STAND_IN_GH_LOG'] ?? '/dev/null', `${JSON.stringify({ args, input })}\n`);
if (process.env['STAND_IN_GH_FAIL'] === '1' || args[0] === 'pr') fail(PROJECTS_CLASSIC_ERROR);
if (args[0] !== 'api') fail(`the stand-in knows only gh api, not gh ${args[0] ?? ''}`);
const stateFile = process.env['STAND_IN_GH_STATE'] ?? '';
const state = JSON.parse(readFileSync(stateFile, 'utf8')) as State;
const result = answer(state, parse(args, input));
if (!result.ok) fail(result.error);
writeFileSync(stateFile, JSON.stringify(state));
process.stdout.write(`${JSON.stringify(result.value)}\n`);
