# Build log

| Prompt | Commit | What Tirion did | What SonarQube found and how it was fixed |
| --- | --- | --- | --- |
| 1 | 72b3e4f | Scaffold, CI with SonarQube scan, ticket statuses with a 100-pair transition test (13 tests, 100% coverage) | First analysis passed CI. Gate result: FILL IN |
| 2 | (hash) | Examiner, fake upstream, 7 probes, 3 fixture servers (90 tests, 99.65% lines). Fixed 0% coverage by measuring the preload in its child process, not excluding it | Gate: FILL IN |
| 3 | (hash) | Event log with hash chain and redactor, verify-log, atomic ticket ledger | - |
| fix | (hash) | Fixed SonarQube findings | Gate FAILED: reliability D, security C. 1 bug (S2871 unstable sort), 4 path traversal (S8707) in CLI args, 1 smell (S7727). Tirion added a shared path-confinement helper with ../, absolute-path and symlink tests, and made CI fail on a red gate. Gate now OK, 0 issues |
| 6 | 4930360 | Tirion worker via Omega SubagentSupervisor, sandbox with no inherited env; exit codes and 3 usage-limit kinds mapped; real headless Tirion run edited a file (exit 0, 14.7 s). 291 tests | Gate: FILL IN |
| 7 | d0225a8, 6a7f9e2 | Prover and Surgeon wired to headless Tirion. First real ticket, slack upstream_hang: proof commit e897261 (test fails), repair commit 7a792aa (test passes); upstream_hang FAIL to PASS, all other probes unchanged. Run from my own terminal: no prompts, no orphans, 1.7 MB evidence. Tirion also found and fixed a GC bug in our fetch redirect that made a correct timeout look like a hang | Gate: OK |
| 8 | 80d974f, 5f39cdf, 7931276 | SonarQube and GitHub ports. Real draft PR natrajexplore/servers-archived#1, gate PASSED on repair commit 56e63ff, read by the program itself. Fixed along the way: gh CLI GraphQL bug (switched to REST), port read the base commit instead of the analysed one (now project_pull_requests/list, with real fixtures). Resume re-ran only wait_for_gate; verify-log: 4 restarts, 0 human inputs | Gate: OK |
| 9 | 3d0cfde | Triage, Skeptic, Newcomer as Omega agent steps with tools: [] and code-checked output; only Skeptic ACCEPT reaches REPAIRED. 576 tests | Gate: FILL IN |
| 9 (eval) | - | Skeptic eval against the real model (claude-cli:opus, reported as claude-opus-5-5): 3 runs, 5/5 verdicts right each time (rejected swallowed error, 10-minute timeout, empty test, removed tool; accepted good repair). Results in runs/skeptic-eval/ | - |
| fix | 6be66a8 | Fixed SonarQube findings after prompt 9 | Gate FAILED: reliability C. S8786 regex with super-linear backtracking on untrusted Tirion output; S7727 map. Tirion rewrote the parser without backtracking, added an adversarial long-input test, and added two rules to AGENTS.md so it doesn't recur. Gate OK |
