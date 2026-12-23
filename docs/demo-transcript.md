# Nightwright demo video: transcript

Length 2:55. Voice-over generated with Kokoro TTS (open-source text-to-speech) from a script written by the author.

## Intro

**[0:00]** Nightwright. A night crew of AI agents that repairs abandoned MCP servers while you sleep, and every repair comes with proof.

## Built with Tirion, checked by SonarQube

**[0:09]** AI agents depend on MCP servers, and many of them were abandoned. When the upstream API hangs, errors, or sends junk, these servers lie to the agent: a failure looks like a success.

**[0:24]** I built Nightwright with Tirion, Sonar's coding agent, as the main build tool. Here, Tirion gets a real task from today's demo nights: a preflight bug in a fresh clone, and a misleading line in the morning report.

**[0:39]** It reads the code, writes the tests first, makes the fix, and runs the full check: nine hundred and ninety-six tests, full coverage on the new code, and all eighteen crash scenarios of the plug test.

**[0:53]** Then it pushes and waits for CI. GitHub Actions is green, and the SonarQube Cloud quality gate on main has passed. I never weakened the gate. When it found real issues, Tirion fixed the code, not the rule.

## The crew on Omega

**[1:18]** Now the crew itself, running on Omega by Future AGI, on demo branches. The Examiner probes the server behind a fake upstream. Triage ranks the tickets. Tirion, as the Prover, writes a test that must fail on the original server. Then Tirion, as the Surgeon, starts the repair.

## Pull-the-plug test

**[1:40]** That's when I pull the plug. The process tree shows the orchestrator, a guard, and Tirion in its own process group.

**[1:48]** Kill dash nine on the orchestrator. Two seconds later, nothing is left. The guard took the worker down with it.

**[1:56]** I restart the same command. The crew takes over the stale lock, resumes the same night, and starts again at the repair step. Prove and verify proof are not run again: finished work stays finished.

## The resumed night finishes

**[2:22]** The resumed night finishes on its own: the quality gate on the pull request, a Skeptic agent that tries to refute the repair, and a Newcomer agent that checks a fresh model can still use the server.

## Results

**[2:41]** The official night ran nine hours seventeen minutes unattended, with zero human inputs. Thirteen repairs, each with proof. Nothing is merged: the crew proposes, a person decides.
