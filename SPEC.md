# Nightwright: design spec

> "AI agents are only as good as their tools. Nightwright fixes the tools while you sleep."

## 1. The chore
MCP servers are how AI agents reach Slack, GitHub, maps and everything else. Many were written in a weekend, then abandoned. When one hangs or returns a raw parse error, the agent using it stalls or guesses, and nobody knows why. Somebody has to test, fix and modernise them, and nobody wants to.

Scanners and fuzzers for MCP already exist. They hand you a list of problems. **Nightwright hands you repairs with proof.**

**Target:** a personal fork of `modelcontextprotocol/servers-archived` (MIT), reference servers marked "no longer maintained". Measured by reading the code on 17 December 2026, in the six servers below:
- 31 outbound HTTP calls, and not one has a timeout
- No automated tests
- Two SDK versions, 0.5.0 and 1.0.1, both long out of date

**Patients, in order:** `slack`, `gitlab`, `github`, `google-maps`, `brave-search`, `everart`. All are TypeScript and talk to a web API, so one fake upstream serves them all.

## 2. The crew

| Role | Runs as | Job | Hands off |
| --- | --- | --- | --- |
| **Examiner** | Code | Start the server, talk real MCP to it, run every probe, record the symptoms | Recordings |
| **Triage** | Omega agent, no tools | Group symptoms into tickets, rank by harm to an agent, or refuse with a reason | Work order |
| **Prover** | Tirion, headless | Turn the symptom into a failing regression test. Test files only | Failing test |
| **Surgeon** | Tirion, headless | Repair the server. May not touch the proof | Diff |
| **Gatekeeper** | Code | Build, tests, replay every probe, push, SonarQube verdict | Evidence bundle |
| **Skeptic** | Omega agent, no tools, different model from the Surgeon if possible | Try to refute the repair from the diff and evidence | `ACCEPT`, or `REJECT` with a reason |
| **Newcomer** | Omega agent that sees only the server's tool list | Attempt everyday tasks, before and after | Usability score |
| **Reporter** | Code, plus an Omega agent for the prose | Morning report | Report |

Three rules shape everything:
1. **The agent that writes the repair never grades it.**
2. **Models give judgement. Code gives facts.**
3. **Symptoms come from running the server, never from a model reading code and guessing.**

## 3. The probes
Each is deterministic: same server, same probe, same verdict.

| Probe | What it does | A healthy server |
| --- | --- | --- |
| `handshake` | Connect, list tools | Connects, every tool has a valid schema and a description |
| `bad_args` | Missing, wrong-typed and unknown arguments | Clear error naming the field, and still alive for the next call |
| `upstream_error` | Fake upstream returns 401, 404, 429, 500 | `isError` result saying what happened and whether a retry makes sense |
| `upstream_html` | Fake upstream returns a 502 HTML page | Readable error, not `Unexpected token '<'` |
| `upstream_hang` | Fake upstream never answers | Gives up within 30 seconds and says so |
| `odd_data` | Empty lists, missing fields, very large bodies | A sensible answer, with large output limited and labelled |
| `secret_echo` | Every failure above, with a marked fake token | The token never appears in a result or on stderr |

**The fake upstream.** A preload script (`node --import`) sends the server's outbound `fetch`, `http` and `https` calls to a local fake, keeping the original host in a header. Tested in a spike with both built-in `fetch` and `node-fetch` 3: ok, HTML and hang modes all worked through a real MCP client. Any call the fake doesn't recognise fails loudly. Nothing goes to the real internet.

**The hang probe runs on up to 8 servers at once.** A hung call only waits, so its calls are dealt over several server processes. Each has a fake upstream of its own and one call at a time, so every call is made, timed and counted as it would be alone. What it no longer shows is a server that only breaks after more hung calls in one process than its share: at most 4 for `github`'s 26 tools.

**Recordings.** Every probe saves the exact MCP messages with timings as JSON. That's the "before" picture.

**Newcomer score.** For each server, 10 fixed tasks with a known right tool and arguments ("Find the last 5 messages in #general"). The Newcomer sees only the tool list. Code scores its choice. Report it as "7 of 10, then 9 of 10", with the number of trials. It's a model measurement, so it's shown as information and never used as proof.

## 4. What counts as proof
Checked by code, never by a model's claim:
1. The regression test **fails** on the original server and **passes** after the repair.
2. The probe that found the symptom now passes.
3. **Every probe that passed before still passes.**
4. The build and all tests pass.
5. The proof file's SHA-256 is unchanged since the Prover finished.
6. SonarQube's gate on the pull request is green for the exact commit.

## 5. Workflow for one ticket
A ticket is one server plus one kind of failure, such as "slack: every call hangs forever". Each is one Omega workflow (`defineWorkflow`, run by `AgentWorkflowRunner`):

```
open_ticket -> prepare_worktree -> prove -> verify_proof -> repair -> verify_repair -> push -> wait_for_gate -> skeptic -> finish
                                                              ^                                     |             |
                                                              +---- gate red or REJECT (max 2 repair attempts) ---+
```

- A repair that fails a check in `verify_repair` (build, tests, regression test, a replayed probe) also goes back to `repair`, within the same 2 attempts, with the problems, what a failed build or test run said, the attempt's diff and the recording of the probe that still fails. A broken rule (a file outside the Surgeon's paths, a changed proof) ends the ticket at once. Nothing is pushed until `verify_repair` passes for that exact commit.
- **New-code coverage before the push.** The last check of `verify_repair` measures new-code coverage as SonarQube's gate does: on the lines changed since the start commit, outside tests, with the fork CI's own coverage run (`nw-coverage`), (covered lines + covered conditions) / (lines + conditions). Under 80%, the attempt gets one **coverage round**: the Surgeon gets the lines no test reached and adds tests of its own to its verified repair. The round is part of the attempt, not one of the 2 (an inner loop edge, `verify_repair` to `repair`, of 2 passes). After the round, or when coverage cannot be measured, the repair is pushed and the real gate decides.
- **The Surgeon can run the tests as code does.** `nw-test` runs every test of the server behind the preload and the fake upstream, exactly as `verify_repair` will. A plain `node --test` does not: a test that calls an HTTP server of its own on localhost passes there and fails in the check.
- **The time a ticket needs depends on its server.** The shift starts a ticket only when the time left covers 25 minutes (`--ticket-minutes`) plus four sets of probes, the most a ticket runs, at the time the Examiner took on that server this night. If an earlier ticket on that server took longer, usage-limit waits aside, that time counts instead.
- **The Newcomer's time is kept in the plan.** On top of what the ticket needs, the time left must cover 5 minutes for each server that already has a `REPAIRED` ticket this night and no Newcomer score yet. A ticket that fits only without that reserve is not started, and its `ticket_not_started` says so (`newcomerReserveMs`). A refused ticket takes no time and is always closed.
- **The Newcomer runs even past the planned end.** When the ticket loop ends, the Newcomer scores every repaired server, also when a ticket in progress (one waiting out a usage limit, say) ran past the planned end. Each server has a hard cap of 5 minutes: no answer is asked for once it is spent, an answer still out at the cap is stopped, and a usage limit that resets after the cap is not waited for. Each server gets `newcomer_started` (with `pastPlannedEnd`), then `newcomer_scored`, or `newcomer_skipped` with its reason (no tool list, or the cap, with how many answers came in and whether the answer in flight was stopped and its process group killed), or `newcomer_failed`. Nothing is skipped silently.
- **No Newcomer call outlives its cap or the shift.** Each answer is a `claude` call under `nw-guard`, in a process group of its own, with the CLI's 300 s timeout as the guard's deadline. At the cap, and when the shift stops, the call's signal fires: the command port sends the guard SIGTERM, the guard passes it on to the group and kills the group a second later, and the shift waits up to 3 s for the call to end. A stop is logged as `newcomer_stopped`, with whether an answer was in flight and killed; it settles nothing, so a restart scores that server again. When the orchestrator is killed, the guard sees its parent gone and kills the group. Triage's and the Skeptic's `claude` calls run under `nw-guard` the same way, so a kill during any judging agent leaves no process behind.
- **After a red gate**, the next attempt starts from the last attempt's verified repair, not the proof commit: it passed every check code makes, so the Surgeon keeps it and fixes what the gate names. After a Skeptic `REJECT` or a failed check, the next attempt starts again from the proof commit.
- The Surgeon may add test files of its own, new files under the server's `test/`, to cover its code. It may never change the proof.

- **One pull request per server**, branch `<prefix>/<server>`, with two commits per accepted ticket: a proof commit, where the regression test fails, then a repair commit, where it passes. A coverage round, or an attempt that keeps the one before, adds its own commit on top. They are never squashed, so the history itself shows the test failing before the repair. Tickets for the same server run one after another. This avoids a pile of conflicting PRs, and fits the free SonarQube plan, which analyses PRs only when they target main.
- **The branch prefix is `nw`** for the official night. `NW_BRANCH_PREFIX` (`^[a-z][a-z0-9-]{0,15}$`, else the night refuses to start) sets another for a demo night: its branches, push leases (`state/forge.json`, keyed by the demo branch), pull request lookup and evidence all use `<prefix>/<server>`, never `nw/<server>`. Its pull requests are titled `[demo] ...` and their body says they come from a demo night, not the official one. The preflight prints the prefix, the target repo and the `state/` folder in use.
- A rejected ticket returns the branch to its last accepted commit.
- Final statuses: `REPAIRED`, `REFUSED`, `ALREADY_FIXED`, `NO_PROOF`, `REPAIR_FAILED`, `GATE_RED`, `SKEPTIC_REJECTED`.
- **`ALREADY_FIXED` is no failure.** When `prepare_worktree` finds the ticket's probe passing on the server at the ticket's start commit (usually because a repair accepted earlier that night on the same server fixed it too), there is nothing to prove or repair. The report counts it apart from the failures and the timeline shows it without an alarm. A probe that did not run, or was `INVALID`, is still `NO_PROOF`.
- **Statuses.** A ticket has one of eleven statuses (`src/ticket/status.ts`). Four are active: `QUEUED` (waiting to be taken), `RUNNING` (its workflow is going; both repair attempts happen inside it), `QUOTA_PAUSED` (waiting for a usage limit to reset) and `DEFERRED` (a network or provider fault outlasted its retries; a later run picks it up). The other seven are the final statuses above. Allowed transitions, and no others (a status never moves to itself):

  | From | May move to |
  | --- | --- |
  | `QUEUED` | `RUNNING`, `REFUSED` |
  | `RUNNING` | `QUOTA_PAUSED`, `DEFERRED`, `REPAIRED`, `ALREADY_FIXED`, `NO_PROOF`, `REPAIR_FAILED`, `GATE_RED`, `SKEPTIC_REJECTED` |
  | `QUOTA_PAUSED` | `RUNNING` |
  | `DEFERRED` | `RUNNING` |
  | `REPAIRED`, `REFUSED`, `ALREADY_FIXED`, `NO_PROOF`, `REPAIR_FAILED`, `GATE_RED`, `SKEPTIC_REJECTED` | nothing: final |
- A failed ticket never stops the night. A network or provider fault is retried with backoff, then marked `DEFERRED`.
- **Usage limits.** If the model provider says the limit is reached, log `QUOTA_PAUSED` with the reset time if given, wait, and carry on. The log and the report show the pause honestly, and while it lasts the heartbeat says it waits for the limit, not for Tirion. The step stays open through the pause, so a step can last hours while no worker runs.

## 6. Surviving a pulled plug
Judges will test this themselves.

**Save.** Write each `workflow.checkpointed` event to `state/<ticket>.checkpoint.json`: temp file, fsync, rename. Omega awaits the handler, so step N is on disk before step N+1 starts.

**Resume.** At start-up: finish every unfinished ticket with `runner.resume(...)`, then take the next ticket. Tickets with a final status are never reopened.

**The trap.** `kill -9` on the orchestrator does *not* kill the Tirion process it started. This was reproduced on Omega 1.4.2: the worker kept running as an orphan, so a restart would put two agents in one checkout. The same goes for MCP servers being probed. Two defences:
1. `nw-guard`: a small wrapper that starts the child in its own process group, checks its parent PID twice a second, and kills the group when the parent is gone. Tested in a spike: no orphans two seconds after the kill.
2. A lock file per run with PID **and process start time**, so a restart refuses to run beside a live orchestrator and isn't fooled by a reused PID.

**A clean stop.** On SIGINT or SIGTERM, `npm run night` and `npm run ticket` start nothing new, end the step in flight with its worker, programs and servers, log `run_stopped` as the last event, and release the lock. What the ended step came to is thrown away, because a build or a worker the stop killed is no verdict on the repair. One Ctrl+C can arrive twice, from the terminal and from npm, so a repeat within a second is the same stop; a later one ends the process at once.

**The step in flight runs again.** So each step is safe to repeat:

| Step | How a repeat is harmless |
| --- | --- |
| `prepare_worktree` | Deletes and recreates the worktree from the ticket's recorded start commit |
| `prove` | Resets to the start commit first |
| `repair` | Resets to the commit made after `verify_proof` first |
| `push` | Pushes a known commit to `<prefix>/<server>` with a lease. Looks for an open PR before creating one |
| `wait_for_gate` | Reads only |
| Newcomer, per server | Once it starts, `shift.json` marks the Newcomer phase: a restart takes no more tickets and scores only the servers with no `newcomer_scored`, `newcomer_skipped` or `newcomer_failed` in the log. The server in flight is scored again from the start |

## 7. Running Tirion
Started through Omega's `SubagentSupervisor` with a `FileSubagentSessionStore`, a `createShellSubagentProfile`, and a `LocalSandbox` with `inheritEnv: false`. So Tirion never sees the GitHub or SonarQube tokens. Only the Gatekeeper can push.

```
node nw-guard.ts --deadline-ms 1560000 tirion --prompt - --in-process --mode build --access workspace \
  --prompt-permission-mode fail-on-ask --shell-sandbox required \
  --timeout 1500 --format jsonl --result-file <run dir>/result.json
```

- These flags were accepted by Tirion 0.5.0. A full run with a model has not been tested yet.
- Exit codes: `0` done, `1` failed, `75` provider connection lost (retry), `143` timed out, and nw-guard's `124`: killed at its deadline.
- **Code reads Tirion's typed ending from its result file:** `exit_classification` and `incomplete.reason`. For the Prover only, an exit `1` with `exit_classification: incomplete` and `incomplete.reason: recovery_exhausted` is not `NO_PROOF` at once: Tirion's own completion check reran the failing test and gave up, but a failing test is what the Prover is asked for, so the ticket goes on to `verify_proof` and code decides whether the proof holds. A `NO_PROOF` from there names the Prover's ending. Every other ending but `0` (a permission ask, another incomplete reason, a timeout) stays `NO_PROOF`. The Surgeon's endings are unchanged.
- **Three limits, each later than the one before.** Tirion's `--timeout` (1500 s). Then nw-guard's deadline, 60 s later: it kills the worker's process group from outside the orchestrator. Then the supervisor's timeout, 10 s after that, in case the guard is stuck. The supervisor alone is not enough: it signals the guard's process group, not the worker's.
- **A usage limit is `QUOTA_PAUSED` however the run ended**, even killed at a limit after only waiting. Code reads it from Tirion's stderr, its result file, and the typed events of its stream (`service_recovery` with cause `quota`, `claude_limit.resets_at_ms`). When a run had to be stopped and no reset time is known, one short Tirion run (at most 75 s) asks whether the limit is reached. Otherwise a killed run is `HUNG`.
- **Two layers of SonarQube.** If Vortex is available to your organisation, Tirion checks itself while editing. If not, the pull request's analysis is the check. A red gate's issues go back to the Surgeon as its next prompt. The log says which layer ran.

## 8. Evidence
- `runs/<night>/events.jsonl`: append-only. Each line has `seq`, `ts` (UTC), `ticket`, `step`, `actor`, `event`, `detail`, `prevHash`, `hash`. Chaining the hashes makes later edits visible. `npm run verify-log` checks the chain and reports total span, longest gap, time paused for quota, restarts and human inputs.
- A heartbeat says what is running, every 30 seconds, so the log never goes more than a minute without one, in `npm run night` and `npm run ticket` alike. It is labelled `heartbeat` and never counted as work.
- `runs/<night>/<ticket>/`: prompts, Tirion result, diff, recordings before and after, gate response, Skeptic verdict.
- A redactor runs on everything written.

## 9. Morning report
One self-contained HTML page plus a short text version, readable in under a minute:
1. One-line verdict: "9 repaired, 2 refused, 3 failed. Nothing was merged."
2. **A chart for each patient:** probes passing before and after, Newcomer score, PR link, gate status.
3. **Before and after, as the AI agent saw it.** For example: `Unexpected token '<'`, then "Slack is unavailable (502). Safe to retry."
4. **What went wrong:** every failure in plain words. Never hidden, never softened.
5. **What I refused, and why.**
6. The night's timeline, including crashes, resumes and quota pauses.

Every number is computed from `events.jsonl`. A model may write sentences, but the build fails if the prose contains a number that is not in the computed facts.

## 10. Commands
| Command | Does |
| --- | --- |
| `npm run examine -- --server slack` | Probe one server and print its chart. No model needed |
| `npm run night -- --hours 7` | Start the shift, or resume an unfinished one |
| `npm run report` | Rebuild the morning report from the log |
| `npm run verify-log` | Check the log |
| `npm run plug-test` | Start, `kill -9` mid-step, restart, and show no finished step ran twice |

`plug-test` uses fake SonarQube, GitHub and Tirion workers so a judge can run it without keys. It prints **FIXTURE MODE** on every screen. The video must show the real system.

## 11. Out of scope
Auto-merge, HTTP transport, Python servers, finding new security holes in other people's live servers, a web app. If time is short, drop the Newcomer first, the report styling second, and the crash tests never.
