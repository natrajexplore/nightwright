# Nightwright

> AI agents are only as good as their tools. Nightwright fixes the tools while you sleep.

Nightwright is a night crew of agents that repairs abandoned MCP servers. It starts each server, talks real MCP to it against a local fake upstream, and records what breaks. Then it writes a failing regression test, repairs the server, proves the repair with code-checked facts, and opens a draft pull request on a fork. Every repair carries a before-and-after recording as proof. The crew never merges: a human does.

The design is in [`SPEC.md`](SPEC.md), the rules for the coding agent in [`AGENTS.md`](AGENTS.md), and the history of how it was built, prompt by prompt, in [`BUILD-LOG.md`](BUILD-LOG.md).

## The two repositories

| Repository | What it is |
| --- | --- |
| [`natrajexplore/nightwright`](https://github.com/natrajexplore/nightwright) (this one) | **The submission.** The crew: TypeScript, Omega workflows, ports, tests, CI and its own SonarQube project `natrajexplore_nightwright`. |
| [`natrajexplore/servers-archived`](https://github.com/natrajexplore/servers-archived) | **The patient.** A fork of `modelcontextprotocol/servers-archived`, the reference servers that are no longer maintained. The crew pushes its repairs here as draft pull requests, one per server, on branch `nw/<server>` (a demo night uses its own prefix, see [A demo night](#a-demo-night)). SonarQube project `natrajexplore_servers-archived`. |

The fork's `main` is the upstream code as it was abandoned (its last upstream commit is from 28 May 2025), plus two commits of ours that only touch `.github/workflows/`: the upstream workflows are removed (one of them publishes releases), and [`sonarqube.yml`](https://github.com/natrajexplore/servers-archived/blob/main/.github/workflows/sonarqube.yml) builds, tests and scans.

**The fork's `main` gate is red, and that is expected.** The scan of `main` (commit `91594a2`) ended with `QUALITY GATE STATUS: FAILED` in [CI run 50440029556](https://github.com/natrajexplore/servers-archived/actions/runs/50440029556). SonarQube Cloud counts 1 bug, 42 vulnerabilities and 0.0% coverage over 6,413 lines of the old code. Nightwright does not try to make `main` green. **Each repair pull request is judged only on its new code**, by the same "Sonar way" gate: reliability, security and maintainability rating A, coverage at least 80%, duplication at most 3%, and every security hotspot reviewed.

The crew never pushes to, or opens anything against, a `modelcontextprotocol/*` repository. `src/config/config.ts` refuses such a `NW_TARGET_REPO`, and the night's preflight refuses a fork the signed-in GitHub user does not own.

## The crew

```mermaid
flowchart LR
    subgraph code["Code: facts"]
        EX[Examiner<br/>runs every probe]
        GK[Gatekeeper<br/>build, tests, probes,<br/>push, SonarQube gate]
        RP[Reporter<br/>report from events.jsonl]
    end
    subgraph tirion["Tirion, headless: writes code"]
        PR[Prover<br/>failing regression test,<br/>test files only]
        SU[Surgeon<br/>repairs the server,<br/>may not touch the proof]
    end
    subgraph omega["Omega agents, no tools: judgement"]
        TR[Triage<br/>symptoms to ranked tickets,<br/>or refuses with a reason]
        SK[Skeptic<br/>tries to refute the repair:<br/>ACCEPT or REJECT]
        NC[Newcomer<br/>everyday tasks from<br/>the tool list only]
    end
    EX -- recordings --> TR
    TR -- work order --> PR
    PR -- failing test --> SU
    SU -- diff --> GK
    GK -- evidence bundle --> SK
    GK -- red gate issues --> SU
    GK -- failed check, with its recording --> SU
    SK -- REJECT, 2 attempts max --> SU
    SK -- ACCEPT --> RP
    NC -- score before and after --> RP
```

One ticket is one server plus one kind of failure, such as "slack: every call hangs forever". It runs as one Omega workflow:

```
open_ticket -> prepare_worktree -> prove -> verify_proof -> repair -> verify_repair -> push -> wait_for_gate -> skeptic -> judge -> finish
```

A repair that fails a check in `verify_repair`, a red gate or a Skeptic `REJECT` sends the ticket back to `repair`, at most twice in all. The Surgeon then gets what failed: the problems, its last diff and the recording of the probe that still fails, or the gate's issues, or the Skeptic's reason. Nothing is pushed before `verify_repair` passes.

## Why each repair can be trusted

Three rules shape the crew (SPEC section 2):

1. **The agent that writes the repair never grades it.** Tirion writes the test and the repair. A different agent, the Skeptic, judges it, and it sees the diff and the evidence but not the Surgeon's explanation. Only a Skeptic `ACCEPT` can move a ticket to `REPAIRED`.
2. **Models give judgement. Code gives facts.** Exit codes, probe results, test results, file hashes, gate status, counts and times are all checked by code.
3. **Symptoms come from running the server**, never from a model reading code and guessing.

A repair is proven by six facts, every one checked by code (SPEC section 4):

1. The regression test **fails** on the original server and **passes** after the repair.
2. The probe that found the symptom now passes.
3. Every probe that passed before still passes.
4. The build and all tests pass.
5. The proof files' SHA-256 is unchanged since the Prover finished, so the Surgeon cannot weaken the test.
6. SonarQube's gate on the pull request is green **for the exact commit pushed**. `src/adapters/sonar-gate.ts` reads the analysed commit from `project_pull_requests/list` and refuses an analysis of any other commit.

The pull request keeps two commits per ticket, never squashed: a proof commit, where the test fails, then a repair commit, where it passes. So the history itself shows the test failing before the repair.

What keeps the evidence honest:

- **The probes are deterministic.** A preload script (`node --import`) sends every outbound `fetch`, `http` and `https` call to a local fake upstream. Nothing reaches the real internet, and the server only ever sees marked fake tokens.
- **The log is hash-chained.** Each line of `runs/<night>/events.jsonl` holds the hash of the line before it, so a later edit shows. `npm run verify-log` checks the chain. A redactor runs on everything written.
- **The report cannot invent numbers.** `npm run report` builds the morning report only from `events.jsonl`, and fails if the prose contains a number that isn't in the computed facts.
- **The workers never see a token.** Tirion and the `claude` CLI run with only `PATH` and `HOME`, never `GITHUB_TOKEN` or `SONAR_TOKEN`. Only the Gatekeeper pushes.
- **The Skeptic is tested against bad repairs.** `npm run skeptic-eval` gives it four bad repairs (an error swallowed into a fake success, a ten-minute timeout, a test that cannot fail, a removed tool) and one good repair. Code decides each pass from the verdict.

## Set-up from scratch (Linux or WSL2)

The crash handling relies on Unix process groups and reads process start times from `/proc`. Nightwright was built and run on WSL2.

### 1. Tools

| Tool | Used for | Version used here |
| --- | --- | --- |
| Node.js 22.18 or later, with npm | everything | v22.24.0 |
| git | worktrees, commits | |
| `gh`, signed in | pull requests, through `gh api` | 2.108.0 |
| `tirion`, signed in | the Prover and Surgeon | 0.5.0 |
| `claude` (Claude Code), signed in | Triage, Skeptic and Newcomer | 2.1.352 |

Check the sign-ins:

```bash
gh auth status            # sign in with: gh auth login
claude auth status        # sign in with: claude auth login
tirion auth status        # the claude-plan provider should say "ok"
```

### 2. Nightwright

```bash
git clone https://github.com/natrajexplore/nightwright.git
cd nightwright
npm ci
npm run check
```

That is all the plug test, the fixture examinations and the test suite need. No keys. On 19 December 2026 a fresh clone passed `npm run check`: 73 test files, 98.7% of statements covered.

### 3. The fork (for real runs only)

1. On GitHub, fork `modelcontextprotocol/servers-archived` to your own account.
2. In your fork, delete the old workflows in `.github/workflows/`, and add a SonarQube workflow. Copy [`sonarqube.yml`](https://github.com/natrajexplore/servers-archived/blob/main/.github/workflows/sonarqube.yml) from our fork and change `SONAR_ORGANIZATION` and `SONAR_PROJECT_KEY`.
3. In SonarQube Cloud, import the fork, turn off Automatic Analysis, and add the `SONAR_TOKEN` secret to the fork's Actions settings. Run the scan on `main` twice, because SonarQube computes no gate on the first analysis.
4. Clone and build:

```bash
git clone https://github.com/<you>/servers-archived.git
cd servers-archived
npm ci
for s in slack gitlab github google-maps brave-search everart; do npm run build --workspace src/$s; done
```

Each patient then starts as `node src/<name>/dist/index.js`, which is what the Examiner runs, from `NW_TARGET_DIR` or a ticket's worktree.

### 4. Environment

Settings come from environment variables only, never from files.

| Variable | Needed by | Meaning |
| --- | --- | --- |
| `NW_TARGET_DIR` | `examine` of a patient, `ticket`, `night` | Absolute path of the built fork checkout |
| `NW_TARGET_REPO` | `ticket --until gate`, `night` | The fork, `owner/name`. Never a `modelcontextprotocol/*` repo |
| `NW_SONAR_PROJECT` | `ticket --until gate`, `night` | The fork's SonarQube Cloud project key |
| `NW_BRANCH_PREFIX` | `ticket`, `night` | Optional. The branch prefix, `<prefix>/<server>`. Default `nw`, the official branches. Another, such as `demo`, makes a demo night. Must match `^[a-z][a-z0-9-]{0,15}$` |
| `NW_TRIAGE_MODEL`, `NW_SKEPTIC_MODEL`, `NW_NEWCOMER_MODEL` | `night`; `skeptic-eval` needs the Skeptic's | `claude-cli:<model>`, such as `claude-cli:opus` |
| `SONAR_TOKEN` | the gate port | Only for a private SonarQube project |
| `GITHUB_TOKEN` or `GH_TOKEN` | `gh` | Optional, if `gh` is not signed in |

Example:

```bash
export NW_TARGET_DIR="$HOME/servers-archived"
export NW_TARGET_REPO=<you>/servers-archived
export NW_SONAR_PROJECT=<you>_servers-archived
export NW_TRIAGE_MODEL=claude-cli:opus NW_SKEPTIC_MODEL=claude-cli:opus NW_NEWCOMER_MODEL=claude-cli:opus
```

## Commands

| Command | Does | Needs |
| --- | --- | --- |
| `npm run check` | Lint, types, tests and coverage, as CI runs them | nothing |
| `npm run lint` / `npm run typecheck` / `npm test` / `npm run coverage` | Each part of `check` alone | nothing |
| `npm run examine -- --server <name> [--out runs/<dir>]` | Probe one server and print its chart. No model. Servers: `fixture-healthy`, `fixture-hang`, `fixture-leaky`, and the patients `slack`, `gitlab`, `github`, `google-maps`, `brave-search`, `everart` | `NW_TARGET_DIR` for a patient |
| `npm run plug-test` | Kill the orchestrator mid-step, restart it, check the log and the process table. See below | nothing |
| `npm run ticket -- --server <name> --probe <probe> --failure "<text>" [--night <name>] [--until verify_repair\|gate]` | One real ticket. By default it stops once the repair is verified and pushes nothing. `--until gate` pushes to the fork, opens or updates the draft PR and waits for the gate. The same `--night` resumes. `Ctrl+C` or `SIGTERM` stops it cleanly | Tirion; for `gate`, `gh`, `NW_TARGET_REPO`, `NW_SONAR_PROJECT` |
| `npm run night -- --hours <n> [--servers slack,gitlab,...] [--ticket-minutes <n>] [--newcomer-trials <n>]` | Preflight, then the shift: examine, triage, tickets until the hours run out, Newcomer scores. A ticket starts only if it fits with 5 minutes kept back per repaired server; the Newcomer then runs on each repaired server, even past the planned end, capped at 5 minutes per server, each `claude` call under `nw-guard` so a call stopped at the cap, by a stop or by a kill leaves no process behind. Resumes an unfinished shift; a restart during the Newcomer scores only the servers not yet scored. `Ctrl+C` or `SIGTERM` stops it cleanly | everything in the set-up |
| `npm run verify-log -- [--night <name> \| <path>]` | Check a night's hash chain. Reports span, longest gap, quota pauses, restarts, human inputs and the tickets closed by final status (`ALREADY_FIXED` on its own) | a log under `runs/` |
| `npm run report -- [--night <name>]` | Rebuild `report.html` and `report.txt` from the night's `events.jsonl`, and print the text | a log under `runs/` |
| `npm run skeptic-eval -- [--runs <n>]` | Run the Skeptic on the five cases in `test/skeptic/cases.ts`, `--runs` times (default 3) | `NW_SKEPTIC_MODEL`, `claude` |

The probes are `handshake`, `bad_args`, `upstream_error`, `upstream_html`, `upstream_hang`, `odd_data` and `secret_echo`.

Exit codes: `examine` returns 0 even when probes fail; it returns 1 only when a probe's verdict is `INVALID`. `night` returns 2 when the preflight or the arguments fail, and 3 when another night holds the run lock.

What these printed on 19 December 2026:

- `npm run examine -- --server fixture-hang`: 6 of 7 probes passed, `upstream_hang` failed, as built.
- `npm run examine -- --server slack` on the fork's `main`: 2 of 7 probes passed (`handshake`, `secret_echo`). For example, every tool answered a 502 HTML page with `Unexpected token '<'` as a success, no tool answered within 30 s of a hung upstream, and a very large body came back at 2,877,789 characters.
- On 20 December 2026, the other five on the fork's `main`, each 2 of 7 (`handshake` and `secret_echo` passed, the other five probes failed, none `INVALID`): `gitlab`, `github`, `google-maps`, `brave-search`, `everart`. For example, no tool of any of them answered within 30 s of a hung upstream; `google-maps` answered a 502 HTML page with `Unexpected token '<'`, and a reply with missing fields with `Cannot read properties of undefined`; `brave-search` returned a very large body at 1,899,236 characters; `github` and `gitlab` threw upstream errors as protocol errors instead of `isError` results.
- `npm run night` with no `NW_TARGET_DIR`: `Refusing to start: set NW_TARGET_DIR to the checkout of the target fork`.
- `NW_SKEPTIC_MODEL=claude-cli:opus npm run skeptic-eval -- --runs 1`: 1 of 1 runs had every verdict right.

A night's evidence goes to `runs/<night>/`. All of `runs/` is gitignored, so test runs and rehearsals are never committed by accident. The official night's folder is added on purpose with `git add -f runs/<night>`.

## A demo night

A demo night, such as one recorded to show the plug being pulled, must not touch the official night's pull requests or its state.

- **Use its own Nightwright checkout.** `state/`, `worktrees/` and `runs/` belong to the checkout. In the official checkout a demo would share the ledger (so it would skip every ticket the official night closed) and `state/git.json` (whose per-server accepted commits it would overwrite).
- **Set a branch prefix.** With `NW_BRANCH_PREFIX=demo` every branch, push lease and pull request lookup uses `demo/<server>`; nothing is pushed to `nw/<server>`. The demo's pull requests are titled `[demo] Nightwright: repairs for <server>` and say in their body that they come from a demo night.
- **It may share the fork checkout.** Nightwright only reads `NW_TARGET_DIR`: it clones and fetches from it, copies its `node_modules`, reads its `HEAD` as a new server's start commit, and the Examiner runs its built `dist/`. Do not pull, check out or rebuild it while either night runs.
- **Read the preflight.** It prints the branch prefix, the target repo and the `state/` folder before anything starts.

```bash
git clone ~/nightwright ~/nightwright-demo && cd ~/nightwright-demo && npm ci
export NW_BRANCH_PREFIX=demo   # plus the variables above, with the same NW_TARGET_DIR and NW_TARGET_REPO
npm run night -- --servers slack,everart --hours 1.5 --ticket-minutes 15
```

On the same fork the demo's pull requests are real draft pull requests beside the official ones: the fork's CI analyses every pull request to `main`, so each `[demo]` one gets its own SonarQube gate. Close them after the recording; the crew never merges.

## The plug test

```bash
npm run plug-test
```

It runs in **FIXTURE MODE**: fake git, GitHub, SonarQube and Tirion, so it needs no keys and touches nothing outside a temp folder. The processes, `SIGKILL` and `nw-guard` are real. Every line the test itself prints starts with `FIXTURE MODE │`.

It makes one clean run as the reference. Then for each step of that run (both repair attempts included), and once between writing a checkpoint's temp file and renaming it, it starts the orchestrator as a child process, stops it inside that point, kills it with `SIGKILL` and starts it again. Before each restart it makes the lock file name a live, unrelated process, as a reused PID would. It then checks that:

- no finished step ran again, and only the step in flight was repeated;
- the ticket reached the same final status, and the hash chain holds;
- no worker or MCP server outlived the kill by more than two seconds, and none is left at the end.

In the `skeptic#2` scenario the kill lands inside the Skeptic's real `claude` call under `nw-guard`, made by the same code as at night, with a stand-in `claude` that ignores SIGTERM and keeps a child in its process group. Both must be alive at the kill and gone within two seconds of it.

One more scenario runs a whole shift (`test/plug/shift-fixture.ts`) that repairs `slack` and `github`, and kills it during the Newcomer's first answer on `github`. That answer is the real guarded `claude` call, with a stand-in `claude` (`test/fixtures/fake-claude.ts`) that ignores SIGTERM and keeps a child in its process group. Both must be alive at the kill and gone within two seconds of it, as must its `nw-guard`. The restart must take no ticket, keep `slack`'s score, start `github` again and score it once, end the shift once, and give the same scores as a clean shift.

It exits 0 only when every scenario passes. CI runs it on every push to `main` and every pull request, right after `npm run check`, so a broken crash scenario fails the build.

## What SonarQube checks, and when

| Project | When | What |
| --- | --- | --- |
| `natrajexplore_nightwright` | Every push to `main` and every pull request ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) | `npm run check` writes `coverage/lcov.info`, `npm run plug-test` runs, then the SonarQube Cloud scan covers `src/` with `test/` as tests. `sonar.qualitygate.wait=true`, so a red gate fails the CI run. |
| `natrajexplore_servers-archived` | Every push to `main` and every pull request to `main` (the fork's `sonarqube.yml`) | Builds and tests only the servers the change touches, with coverage, and scans the commit pushed. It also waits for the gate. |
| A repair PR, inside the crew | The `wait_for_gate` step | The Gatekeeper reads the gate for the exact commit it pushed. A red gate's issues go back to the Surgeon as its next prompt. A gate that never answers is an infrastructure fault: the ticket is deferred, never judged. |

Both projects use the "Sonar way" gate on new code: reliability, security and maintainability rating A, coverage at least 80%, duplication at most 3%, and 100% of security hotspots reviewed. On 19 December 2026 the `nightwright` gate was OK, with new-code coverage at 96.2%. The rules in `AGENTS.md` forbid weakening the gate: no `NOSONAR`, no wider exclusions, no "won't fix".

`BUILD-LOG.md` records each SonarQube finding during the build and how it was fixed: for example an unstable sort, path traversal in CLI arguments, and a regex that could backtrack on untrusted text.

## Results from the night run

**The official night run has not happened yet.** There is no committed `runs/<night>/` folder, and no report from a full night. This section will link that log and its pull requests once the run is done.

Evidence that already exists:

- **[natrajexplore/servers-archived#1](https://github.com/natrajexplore/servers-archived/pull/1)**, a draft pull request opened by the crew on branch `nw/slack` for the ticket "slack: no answer within 30 s when the upstream hangs". It has two commits: the regression test (`3bef414`) and the repair (`3bba90f`). SonarQube's gate on head commit `3bba90f` is **OK**: 0 bugs, 0 vulnerabilities, 0 code smells, new-code coverage 90.5%, duplication 0.0% ([SonarQube](https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=1)). The fork's CI passed for that commit.
- **The Skeptic eval**: [`runs/skeptic-eval/2026-12-19T08-37-27.426Z/results.json`](runs/skeptic-eval/2026-12-19T08-37-27.426Z/results.json). On `claude-cli:opus`, 3 of 3 runs had all five verdicts right. Every prompt and review is in the same folder.
- **[`BUILD-LOG.md`](BUILD-LOG.md)**: each build prompt, its commit, what Tirion did and what SonarQube found. It also describes two runs whose logs are on the build machine and not committed: a ticket run that resumed after 4 restarts with 0 human inputs, and a 21-minute shift (`--hours 0.5`) that repaired `slack-upstream_hang` with a Skeptic `ACCEPT` and left 4 tickets not started for lack of time. `npm run verify-log` on that shift's log said: chain OK, 66 events (20 of them heartbeats), 0 restarts, 0 human inputs.

## Known limits

- **The official night run has not happened.** The longest real shift so far is the 21-minute rehearsal above.
- **Every patient fails 5 of 7 probes, against fakes.** On 20 December 2026 all six were examined from the built fork (`npm run examine`). Each passes only `handshake` and `secret_echo`, and fails `bad_args`, `upstream_error`, `upstream_html`, `upstream_hang` and `odd_data`. No call reached a route the fake did not know, so no probe was `INVALID`. One full examination took 39 s (`everart`, 1 tool) to 916 s (`github`, 26 tools), mostly the 30 s hang probe for each tool. Since 21 December 2026 that probe runs on up to 8 servers at once: on the same `github` repair, `verify_repair` went from 711 s to 165 s.
- **The fake APIs are written by hand, not recorded.** `src/upstream/apis/` holds one profile each for GitLab, GitHub, Google Maps, Brave Search and EverArt: only the routes the server's tools call, with replies shaped from the server's own schemas and each API's documented examples. A call to a known host that matches no route is refused, loudly, like a call to an unknown host, and makes the probe `INVALID`. `slack` has no profile and still gets the generic replies (`{"ok":true}`, `[]`, `{}`).
- **`gitlab`'s file create or update fails even when the upstream is fine.** The fake answers it as GitLab documents (`file_path` and `branch` only), and the server's schema wants a `commit_id`. That is a finding against GitLab's documentation, not a live call.
- **`everart` opens every image it makes in a browser.** The preload refuses to start any URL or browser opener (`xdg-open`, `powershell`, `open` and the like) or any Windows program (a `.exe`, or anything under `/mnt/<drive>/`), and says so, so nothing is opened. On this machine, then, `generate_image` never succeeds under examination, and some of its findings quote that refusal. On WSL2 the opener it tries is `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`, by its full path. Its `bad_args` failures are that refusal: the server sends a missing or wrong-typed `prompt` on to the API, so the call only stops when it tries to open the image. Re-examined under the host guard on 20 December 2026, it tried 4 times (`bad_args` and `odd_data`), and each attempt is in its recording.
- **No patient may start a program on the host.** Every patient run (the Examiner's server, the Gatekeeper's test runs, and Tirion as Prover and Surgeon) gets a fresh folder of stubs first on its `PATH` for `xdg-open`, `open`, `wslview`, `powershell`, `powershell.exe`, `cmd.exe` and `explorer.exe`, with `BROWSER` set to a stub too, and no `PATH` entry under a Windows drive. A stub records the attempt and exits 126. The preload's refusals go to the same log. The evidence is in each probe recording's `blockedPrograms` and on the chart, in the Gatekeeper's `checks/<server>-tests.log`, and in Tirion's `<run>/blocked-programs.jsonl`. Three gaps remain:
  - Inside Tirion there is no preload, because it would send Tirion's own model calls to the fake. A program started there by its full path, such as `/mnt/c/.../powershell.exe`, goes past the stubs. On this machine such a start failed anyway, because a patient's environment never carries `WSL_INTEROP`. That was checked by hand and is not enforced.
  - The stubs write their log in the system temp folder. Tirion's shell sandbox has not been tested with a real model run, so whether it lets a stub write there is unknown. If it does not, the stub still fails and says so on stderr, which is kept in Tirion's stream.
  - Only `/mnt/<letter>` counts as a Windows drive. A WSL set to mount drives somewhere else (`automount.root` in `/etc/wsl.conf`) keeps those `PATH` entries, though the preload still refuses any `.exe`.
- **`brave-search` limits itself to one request a second.** Its probes wait 1.1 s before each call so that every call reaches the fake upstream; without the wait the verdicts would depend on timing.
- **The new Newcomer tasks have not been scored yet.** The tasks for the five new patients were rewritten to turn on optional arguments, enum values and tool choice (a draft merge request, a branch from a named ref, the model ID for a style, a page offset, a search radius), so a poorly described tool should lose points. No Newcomer run has measured them yet, and `slack`'s tasks are unchanged, so it may still score 10 of 10 before and after.
- **The Skeptic and the Surgeon are both Claude Opus.** SPEC asks for a different model if possible. The only model route built so far is `claude-cli`.
- **The Newcomer score is a model measurement.** It is shown as information, with its number of trials, and never used as proof.
- **The fork's `main` gate is red** from the old code. Only the new code in each pull request is judged.
- **All of this runs on Linux and WSL2.** The process start-time check reads `/proc`; other systems fall back to `ps`, which was not tested here.
- **Usage limits.** Tirion and the `claude` CLI draw on the same Claude plan. A usage limit pauses the night (`QUOTA_PAUSED`, logged with its reset time when the provider gives one) rather than failing it, so a long pause would show in the log.
- **The crew never merges**, and never runs against `modelcontextprotocol/*` repositories.
- **A headless Tirion stops at any approval ask (`--prompt-permission-mode fail-on-ask`), and two Provers of 21 December 2026 ended `NO_PROOF` on one:**
  - `slack-upstream_hang`: after writing its test, a shell call was refused as "This destructive action needs your approval"; the stream does not record which call.
  - `gitlab-upstream_hang`: a shell call was refused because "its effect cannot be statically bounded" (command substitution, `eval` or inline code); the stream does not record which call.
  - The mode stays as SPEC section 7 sets it. The third ask that night, `everart`'s read through the `node_modules` link to the fork, is gone: the packages are now copied into each clone.

## AI tools used

- **Tirion** is the build tool. The build prompts are in [`TIRION-PROMPTS.md`](TIRION-PROMPTS.md), and `BUILD-LOG.md` records what Tirion did for each. Tirion runs Claude Opus 5.5 through a Claude plan, signed in via Claude Code (`tirion auth status` shows the `claude-plan` provider). At run time, headless Tirion is also the crew's Prover and Surgeon.
- **The `claude` CLI** runs the Skeptic, Triage and Newcomer agents (`claude-cli:<model>`, see `src/agents/model-route.ts`), through the same Claude plan. It runs in print mode with every tool, MCP server, setting source and slash command turned off, so it can only answer. Every such call runs under `nw-guard`, so none outlives a stop or a killed orchestrator.
- **Claude (chat)** was used for planning and for writing the spec.

## Licence

MIT. See [`LICENSE`](LICENSE).
