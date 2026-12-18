# Playbook: 17 to 23 December (IST)

**Deadline: Wednesday 23 December, 11:59 PM IST.** Aim to submit by 6 PM.

## Today, before pasting prompts
- [ ] Register at wemakedevs.org/hackathons/nightshift. Star Omega on GitHub, which enters you in the HomeView draw.
- [ ] Use your personal computer, GitHub account and **personal Claude account**. Nothing from work, including a work Claude sign-in.
- [ ] Work in Linux, macOS or WSL2, with Node 22.18 or later. The crash handling relies on Unix processes.
- [ ] Check Tirion really uses your Claude sign-in: run `tirion auth status`, then `tirion --prompt "Reply with the word ready"`. The second one is how the agents will call it at night, so it must work without a window.
- [ ] Get a model for the three Omega agents. **Omega can't use a Claude subscription directly.** It needs an API key, from Anthropic or another provider.
- [ ] Ask in the WeMakeDevs Discord:
  1. "Which SonarQube quality gate is the event's gate, and how do we assign it?" The site doesn't say.
  2. "Do participants get Vortex access? The docs say it needs a paid plan."
  3. "Is it fine for the agents to work on a separate fork while the submitted repo holds the agents?"
- [ ] Create a new public repo `nightwright`. Add these four files as the first commit.
- [ ] Fork `modelcontextprotocol/servers-archived` to your account. In the fork, delete the old workflows in `.github/workflows`, because one of them publishes releases. Then enable Actions.
- [ ] **Go or no-go check:** in the fork, run `npm ci`, then `npm run build --workspace src/slack`. Repeat for the other five servers in `SPEC.md`. If at least four build within an hour, go. This hasn't been tested yet.
- [ ] Sign up for SonarQube Cloud and import **both** repos. Turn off Automatic Analysis on both and scan from GitHub Actions, so coverage is included. The fork needs its own scan workflow on main and on pull requests.
- [ ] Run each scan on main **twice**. The gate isn't computed on the first analysis.

## Schedule

| Day | Build | Done when |
| --- | --- | --- |
| Thu 17 | Set-up, prompts 1 and 2 | `npm run examine -- --server slack` shows real failures |
| Fri 18 | Prompts 3, 4 and 5 | `npm run plug-test` passes |
| Sat 19 | Prompts 6 and 7 | One real Slack ticket is repaired |
| Sun 20 | Prompts 8, 9 and 10. **Overnight rehearsal** | One real PR has a green gate |
| Mon 21 | Fix what broke, prompt 11. **Official run 1** | At least 6 hours in the log |
| Tue 22 | Prompt 12, record the video. **Run 2 if needed** | Video is 3 minutes or less |
| Wed 23 | Social posts, feedback form, submit by 6 PM | Submitted |

If you slip, protect the Monday run. Drop the Newcomer first, then the report's styling.

## The 6-hour run
The rule: untouched for 6 hours **in a row**, with timestamps. Answering an agent's question counts as touching it.
- **Plan for your Claude usage limit.** Headless runs draw on the same limits as your normal Claude use. Sunday's rehearsal tells you whether a night fits. If it doesn't, the choices are a paid API key for the night, or long quota pauses that will look weak to judges. **That's your decision, and so is the spending limit.**
- Avoid heavy Claude use in the hours before the run.
- Run 7 to 8 hours for margin. Plug in, turn off sleep and automatic updates, and start it inside `tmux`.
- Don't pull the plug during this run. Do that separately, so nobody can argue about "untouched".
- In the morning, run `npm run verify-log` and commit the log exactly as it is, failures included.

## Video, 3 minutes at most

| Time | Show |
| --- | --- |
| 0:00 | An AI agent asks Slack a question and gets `Unexpected token '<'`. "Your agent isn't stupid. Its tool is broken." |
| 0:20 | `npm run examine`: the patient's chart, mostly red |
| 0:40 | The crew in one diagram. "The agent that writes the repair never grades it." |
| 0:55 | Tirion building the project: one SonarQube finding, then its fix |
| 1:15 | The night run on one real ticket: failing test, repair, green gate |
| 1:45 | **Pull the plug:** `kill -9` mid-repair, show no orphan, restart, finished steps skipped. One unbroken shot, real system |
| 2:20 | The morning report, including a failure and a refusal |
| 2:45 | The same question to Slack, now answered clearly. Log check, green gate, repo link |

## Submission checklist
- [ ] Public repo, licence, README, no secrets (`tirion secrets` scans local files)
- [ ] SonarQube project link with the gate passing on main
- [ ] Run log of 6 hours or more
- [ ] Video
- [ ] Feedback form on Tirion and Omega. Mention the orphaned worker: it's real, useful feedback
- [ ] README lists Claude as a planning tool
- [ ] X and LinkedIn posts with their links, if you want the social prize

## What could sink it

| Risk | Response |
| --- | --- |
| Most of the code gets written in Claude Code instead of Tirion | Paste every build prompt into Tirion, and keep `BUILD-LOG.md` |
| The old servers don't build | Find out today. The backup is the maintained `modelcontextprotocol/servers` repo, with fewer faults to find |
| Tickets run out before 6 hours | Count them after Sunday's rehearsal, then add servers. Padding the log would mean disqualification |
| The Claude usage limit stops the night | Measure it on Sunday, then decide |
| A PR goes to the upstream repo by mistake, since `gh` can default to it | The code refuses any target you don't own |
