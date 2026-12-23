# Nightwright

> AI agents are only as good as their tools. Nightwright fixes the tools while you sleep.

Nightwright is a night crew of agents that repairs abandoned MCP servers. It starts each server, talks real MCP to it against a local fake upstream, and records what breaks. Then it writes a failing regression test, repairs the server, proves the repair with facts that code checks, and opens a draft pull request on a fork. Every repair comes with a before-and-after recording as proof. The crew never merges: a human does.

**Demo video (2:55):** https://youtu.be/7fYxyMzZMn0  ·  transcript: [`docs/demo-transcript.md`](docs/demo-transcript.md)

**Demo video (2:55):** PASTE_LINK  ·  transcript: [`docs/demo-transcript.md`](docs/demo-transcript.md)

The design is in [`SPEC.md`](SPEC.md), the rules for the coding agent in [`AGENTS.md`](AGENTS.md), and how it was built, prompt by prompt, in [`BUILD-LOG.md`](BUILD-LOG.md).

## The two repositories

| Repository | What it is |
| --- | --- |
| [`natrajexplore/nightwright`](https://github.com/natrajexplore/nightwright) (this one) | **The submission.** The crew: TypeScript, Omega workflows, ports, tests, CI and its own SonarQube Cloud project `natrajexplore_nightwright`. |
| [`natrajexplore/servers-archived`](https://github.com/natrajexplore/servers-archived) | **The patient.** A fork of `modelcontextprotocol/servers-archived`, the reference MCP servers that are no longer maintained. The crew pushes its repairs here as draft pull requests, one per server. **None of them is ever merged.** SonarQube project `natrajexplore_servers-archived`. |

The fork's `main` is the upstream code as it was abandoned, plus two commits that only touch `.github/workflows/` (upstream workflows removed, a SonarQube workflow added). **Its `main` gate is red from the old code, and that is expected** (1 bug, 42 vulnerabilities, 0.0% coverage). Each repair pull request is judged only on its new code, by the "Sonar way" gate.

The crew never pushes to, or opens anything against, a `modelcontextprotocol/*` repository: `src/config/config.ts` refuses such a `NW_TARGET_REPO`, and the preflight refuses a fork the signed-in GitHub user does not own.

## The crew

| Member | Kind | Job |
| --- | --- | --- |
| **Examiner** | code | Starts each server and runs 7 probes over MCP (`handshake`, `bad_args`, `upstream_error`, `upstream_html`, `upstream_hang`, `odd_data`, `secret_echo`) against a local fake upstream, recording every exchange. |
| **Triage** | model, no tools | Turns the recordings into a ranked work order of tickets, or refuses a symptom with a reason. |
| **Prover** | headless Tirion | Writes a regression test that fails on the original server. Test files only. |
| **Surgeon** | headless Tirion | Repairs the server. It may not touch the proof (the proof files' SHA-256 is checked). |
| **Gatekeeper** | code | Build, all tests, all probes, push, and the SonarQube gate for the exact commit pushed. |
| **Skeptic** | model, no tools | Tries to refute the repair from the diff and the evidence, never the Surgeon's explanation. Only its `ACCEPT` makes a ticket `REPAIRED`. |
| **Newcomer** | model, no tools | Meets the server for the first time and picks a tool for fixed everyday tasks, before and after the repair. Information only, never proof. |
| **Reporter** | code | Builds the morning report from `events.jsonl` alone, and fails if its prose holds a number that is not in the computed facts. |

One ticket is one server plus one kind of failure. It runs as one resumable Omega workflow:

```
open_ticket -> prepare_worktree -> prove -> verify_proof -> repair -> verify_repair -> push -> wait_for_gate -> skeptic -> judge -> finish
```

A failed check, a red gate or a Skeptic `REJECT` sends the ticket back to `repair`, at most twice, with what failed. Each pull request keeps two commits per ticket, never squashed: the proof commit, where the test fails, then the repair commit, where it passes.

What keeps it honest: models give judgement, code gives facts (exit codes, probe results, tests, hashes, gate status, counts, times). The log is hash-chained and checked by `npm run verify-log`. Nothing reaches the real internet: a preload sends every `fetch`, `http` and `https` call to the fake upstream, and servers only see marked fake tokens. Tirion and the `claude` CLI run with only `PATH` and `HOME`, never `GITHUB_TOKEN` or `SONAR_TOKEN`.

## The official night: `night-2026-12-21T09-17-06.142Z`

Six patients (`slack`, `gitlab`, `github`, `google-maps`, `brave-search`, `everart`), planned for 8 hours. Report: [`report.html`](runs/night-2026-12-21T09-17-06.142Z/report.html) ([text](runs/night-2026-12-21T09-17-06.142Z/report.txt)); log: [`events.jsonl`](runs/night-2026-12-21T09-17-06.142Z/events.jsonl).

| | |
| --- | --- |
| Span | 9 h 17 min: 2 h 40 min active, 6 h 37 min paused for usage limits (ended 1 h 17 min past plan) |
| Human inputs / restarts | 0 / 0 |
| Hash chain | OK (1,796 events, 1,113 of them heartbeats) |
| Tickets | **13 REPAIRED**, 8 NO_PROOF, 1 REPAIR_FAILED, 8 QUEUED (not started, no time left) |

Pull requests, all draft, all with a green gate on every repair commit: [#1 slack](https://github.com/natrajexplore/servers-archived/pull/1), [#2 gitlab](https://github.com/natrajexplore/servers-archived/pull/2), [#6 google-maps](https://github.com/natrajexplore/servers-archived/pull/6), [#7 github](https://github.com/natrajexplore/servers-archived/pull/7), [#8 brave-search](https://github.com/natrajexplore/servers-archived/pull/8), [#9 everart](https://github.com/natrajexplore/servers-archived/pull/9). (#3, #4 and #5 are closed pull requests from earlier test runs.)

**The Newcomer did not run that night.** It ran only after the ticket loop, and the shift had overrun its planned end through the usage-limit pauses, so every server was skipped with "not enough time left (0s left, 5m 00s needed)". The report says so.

Check it yourself:

```bash
npm run verify-log -- --night night-2026-12-21T09-17-06.142Z
```

## What we fixed after the night

Each is one commit with tests; see `BUILD-LOG.md` for the CI run and gate of each.

- **`recovery_exhausted` is not a lost proof** (`32a3a43`). 4 of the 8 NO_PROOF Provers ended "exit 1, incomplete, recovery_exhausted". Such a run now goes on to `verify_proof`, so code decides whether the test fails on the original server.
- **`ALREADY_FIXED`** (`85ae402`). `slack-upstream_html` was NO_PROOF because the `slack-upstream_error` repair a minute earlier had already fixed it. A ticket whose probe already passes at its start commit now closes as `ALREADY_FIXED`, counted apart, not as a failure.
- **`node_modules` copied into each clone** (`e755070`), not symlinked, so `everart`'s Prover no longer reads outside Tirion's workspace and stops on a permission ask.
- **A Newcomer reserve** (`5358f7e`). A ticket starts only if it fits with 5 minutes kept back per repaired server; after the tickets, the Newcomer scores each repaired server even past the planned end, capped at 5 minutes per server.
- **Guarded `claude` calls** (`81fa52d`, `f11200c`). Every Triage, Skeptic and Newcomer call runs under `nw-guard` in its own process group, so none outlives a stop, a cap or a killed orchestrator.
- **A branch prefix for demo nights** (`79afcae`). `NW_BRANCH_PREFIX` puts a demo on `<prefix>/<server>`, titled `[demo]`, and never touches `nw/<server>`.
- **Preflight in a fresh clone** (`61e78c1`). `gh` now runs from the repo root, so the fork-ownership check works before `state/` exists.
- Report fixes (`1cbec04`, `bcc28c8`): patients, PR and gate per commit, honest before-and-after cards, and tickets closed in an earlier night shown apart rather than as unfinished.

## Demo nights, 22 December 2026

Four shorter nights with `NW_BRANCH_PREFIX=nwdemo`, on the same fork. Their pull requests are titled `[demo]` and the official `nw/*` branches were not touched: [#10 slack](https://github.com/natrajexplore/servers-archived/pull/10), [#11 everart](https://github.com/natrajexplore/servers-archived/pull/11), [#12 gitlab](https://github.com/natrajexplore/servers-archived/pull/12).

| Night | Result |
| --- | --- |
| [`night-2026-12-22T10-48-22.058Z`](runs/night-2026-12-22T10-48-22.058Z/report.html) | 7 repaired (slack 4, everart 3, including `slack-upstream_hang`, a NO_PROOF on the 21st), 1 refused, 1 failed, 1 already fixed. Newcomer scored slack and everart |
| [`night-2026-12-22T11-48-54.155Z`](runs/night-2026-12-22T11-48-54.155Z/report.html) | 0 repaired: Triage refused `everart-bad_args`, and no ticket was left that could finish in time |
| [`night-2026-12-22T13-33-51.923Z`](runs/night-2026-12-22T13-33-51.923Z/report.html) | 3 repaired on gitlab, including `gitlab-upstream_hang`, a NO_PROOF on the 21st. Newcomer scored gitlab |
| [`night-2026-12-22T16-47-53.817Z`](runs/night-2026-12-22T16-47-53.817Z/report.html) | 1 repaired, 1 already fixed. **A real `kill -9` of the orchestrator during `repair#1`** of `gitlab-bad_args`: the restart took over the stale lock (`lock_taken_over`, "holder is gone"), resumed at `repair#1` without redoing the proof, and finished. Restarts 1, chain OK |

That is 11 more repairs. The Newcomer scored all three servers 10 of 10 before and 10 of 10 after (1 trial each): it ran, but these tasks did not tell the servers apart.

```bash
npm run verify-log -- --night night-2026-12-22T16-47-53.817Z   # Chain OK, Restarts 1, Human inputs 0
```

## How to run it (Linux or WSL2)

The crash handling relies on Unix process groups and `/proc`. Nightwright was built and run on WSL2.

**Without any keys** (tests, plug test, fixture servers):

```bash
git clone https://github.com/natrajexplore/nightwright.git && cd nightwright
npm ci
npm run check                                  # lint, types, tests, coverage, as CI runs them
npm run plug-test                              # see below
npm run examine -- --server fixture-hang       # 6 of 7 probes pass, upstream_hang fails, as built
```

**A real night** also needs Node.js 22.18+, `git`, `gh`, `tirion` and `claude` (Claude Code), each signed in (`gh auth status`, `claude auth status`, `tirion auth status`), and your own fork of `modelcontextprotocol/servers-archived` with its old workflows replaced by a SonarQube workflow (copy [ours](https://github.com/natrajexplore/servers-archived/blob/main/.github/workflows/sonarqube.yml)), cloned and built:

```bash
git clone https://github.com/<you>/servers-archived.git && cd servers-archived && npm ci
for s in slack gitlab github google-maps brave-search everart; do npm run build --workspace src/$s; done
```

Settings come from environment variables only:

```bash
export NW_TARGET_DIR="$HOME/servers-archived"          # the built fork checkout
export NW_TARGET_REPO=<you>/servers-archived            # never a modelcontextprotocol/* repo
export NW_SONAR_PROJECT=<you>_servers-archived
export NW_TRIAGE_MODEL=claude-cli:opus NW_SKEPTIC_MODEL=claude-cli:opus NW_NEWCOMER_MODEL=claude-cli:opus
# optional: NW_BRANCH_PREFIX=nwdemo for a demo night (default nw)

npm run night -- --hours 8                              # or --servers slack,everart --hours 1.5
npm run report -- --night <name>                        # rebuild report.html and report.txt from the log
npm run verify-log -- --night <name>
```

The preflight prints the branch prefix, target repo and state folder before anything starts. `Ctrl+C` or `SIGTERM` stops a night cleanly, and running it again resumes it. Run a demo night from its own Nightwright checkout, because `state/`, `worktrees/` and `runs/` belong to the checkout. Other commands: `npm run ticket` (one ticket), `npm run skeptic-eval` (the Skeptic against four bad repairs and one good one).

All of `runs/` is gitignored; the nights above were added on purpose with `git add -f`.

## The plug test

```bash
npm run plug-test
```

It runs in **FIXTURE MODE**: fake git, GitHub, SonarQube and Tirion, so it needs no keys and touches nothing outside a temp folder. The processes, `SIGKILL` and `nw-guard` are real.

After one clean reference run, for each step of the ticket (both repair attempts included, and once between writing a checkpoint's temp file and renaming it) it starts the orchestrator, kills it with `SIGKILL` inside that step, and starts it again, with the lock file naming a live, unrelated process, as a reused PID would. It checks that only the step in flight ran again, the final status is the same, the hash chain holds, and no worker or MCP server outlived the kill by more than two seconds. In the `skeptic#2` scenario, and in a whole-shift scenario killed during the Newcomer, the kill lands inside a real guarded `claude` call, with a stand-in `claude` that ignores SIGTERM and keeps a child; both must be gone within two seconds.

It exits 0 only when all 18 scenarios pass. CI runs it on every push to `main` and every pull request, after `npm run check` and before the SonarQube scan, whose gate must be green (`sonar.qualitygate.wait=true`).

## Known limits

- **8 tickets of the official night were never started.** The usage-limit pauses (6 h 37 min) used up the time. A usage limit pauses a night rather than failing it, because Tirion and the `claude` CLI share one Claude plan.
- **A headless Tirion stops at any approval ask** (`--prompt-permission-mode fail-on-ask`, as SPEC section 7 sets it). Two Provers of 21 December ended `NO_PROOF` on one: `slack-upstream_hang` ("This destructive action needs your approval") and `gitlab-upstream_hang` ("its effect cannot be statically bounded"). The stream does not record which call. Both were repaired in the demo nights, but the mode is unchanged, so it can happen again.
- **The Newcomer has not told a before from an after.** Every score so far is 10 of 10 before and after, with 1 trial. It is shown as information and never used as proof.
- **The fake APIs are written by hand**, one profile per API in `src/upstream/apis/`, from each server's schemas and each API's documented examples, not recorded traffic. `slack` gets generic replies. A call that matches no route makes the probe `INVALID`.
- **`gitlab`'s file create or update fails even with a healthy upstream**: the fake answers as GitLab documents, and the server's schema wants a `commit_id`. That is a finding against the documentation, not a live call.
- **`everart` tries to open every image in a browser.** Patients get stubs for `xdg-open`, `powershell.exe` and the like, and the preload refuses any `.exe`, so nothing is opened and `generate_image` never succeeds under examination. Inside Tirion there is no preload, so a program started there by its full path is not stopped by code (on this machine such a start fails anyway, as `WSL_INTEROP` is not passed on).
- **The Skeptic and the Surgeon are both Claude Opus.** SPEC asks for a different model where possible; the only model route built is `claude-cli`.
- **Linux and WSL2 only.** Other systems fall back to `ps` for process start times, which was not tested.
- **The fork's `main` gate is red** from the old code. Only each pull request's new code is judged.

## AI tools used

- **Tirion** is the main build tool: the build prompts are in [`TIRION-PROMPTS.md`](TIRION-PROMPTS.md) and what it did for each is in `BUILD-LOG.md`. At run time, headless Tirion is also the crew's **Prover** and **Surgeon**.
- **Claude Code / Claude Opus** is Tirion's model provider (Claude Opus 5.5 through a Claude plan, signed in via Claude Code), and, through the `claude` CLI (`claude-cli:<model>`, see `src/agents/model-route.ts`), the model behind **Triage**, the **Skeptic** and the **Newcomer**. The CLI runs in print mode with every tool, MCP server, setting source and slash command turned off, so it can only answer, and each call runs under `nw-guard`.
- **Omega** (`@future-agi/omega-core`) is the agent runtime: workflows, checkpoints, agent steps and the worker supervisor.
- **Claude** (chat) helped with planning and the spec, and with editing the video.
- **Kokoro TTS** made the video's voice-over.

## Licence

MIT. See [`LICENSE`](LICENSE).
