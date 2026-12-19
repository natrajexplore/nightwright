# AGENTS.md: rules for Tirion in this repo

Nightwright is a night crew of agents that repairs abandoned MCP servers, the tools AI agents depend on.
Every repair it offers carries a before-and-after recording as proof. Read `SPEC.md` before any task.

## Stack
- TypeScript, strict mode, ESM, Node 22.18 or later. Tests: Vitest with lcov coverage.
- Agent runtime: `@future-agi/omega-core` from npm. The published types are the truth. Never invent an Omega API: open `node_modules/@future-agi/omega-core/dist/*.d.ts` and check.
- MCP client: `@modelcontextprotocol/sdk`. Coding worker at run time: the `tirion` CLI, headless.
- Few dependencies. Ask before adding one.

## Never
- Never weaken, skip or reconfigure the SonarQube quality gate. No `NOSONAR`, no widened exclusions, no "won't fix" to get to green.
- Never write a secret to a file, log, prompt, test fixture or commit. Secrets come from environment variables only.
- Never let a server under repair reach the real internet or see a real token. It gets fake tokens and the local fake upstream, always.
- Never push to, or open a pull request or issue against, any `modelcontextprotocol/*` repo. The only target is the fork named in `NW_TARGET_REPO`. Always pass `--repo "$NW_TARGET_REPO"` to `gh pr create`.
- Never merge a pull request. The crew proposes and a human merges.
- Never fabricate, backdate, edit or pad a log line. `events.jsonl` is append-only.
- Never let a model decide a fact code can check: exit codes, probe results, test results, gate status, counts, times.

## Always
- Write the test first. New code needs at least 80% coverage, because the gate asks for it.
- Keep functions small (cognitive complexity 15 or less) and free of duplication.
- Every external call (git, gh, SonarQube, tirion, MCP server) goes through an interface in `src/ports/`, so tests use fakes.
- Every side effect must be safe to run twice: the step in flight at a crash WILL run again.
- Finish a task by running `npm run check` (lint, types, tests, coverage) and reporting its real output.
- One task, one commit, with a plain message saying what changed and why.
- Wrap a named function passed to `map`, `filter` or `forEach` in an arrow: `xs.map((x) => f(x))`, not `xs.map(f)`.
- Never run a regex with nested or overlapping quantifiers on untrusted text; scan it with plain string code, or a regex that cannot backtrack.
