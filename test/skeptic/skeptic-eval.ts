/**
 * `npm run skeptic-eval -- [--runs 3]`: runs the Skeptic, on the model in
 * `NW_SKEPTIC_MODEL`, against the four bad repairs and the good one in
 * `cases.ts`, `--runs` times. Passes only when every run rejects all four bad
 * ones and accepts the good one. Code decides each pass from the verdict.
 *
 * Each review is saved, redacted, in `runs/skeptic-eval/<time>/run-<n>/`.
 */
import { writeFileAtomic } from '../../src/evidence/atomic-write.ts';
import { createLocalCommandPort } from '../../src/adapters/command-local.ts';
import { modelProviders } from '../../src/agents/models.ts';
import { createSkeptic } from '../../src/agents/skeptic.ts';
import { REPO_ROOT, agentModels } from '../../src/config/config.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import { modelCwd, saveReview, toolEnv } from '../../src/night/real-ports.ts';
import type { SkepticVerdict } from '../../src/ports/ticket.ts';
import { join } from 'node:path';
import { SKEPTIC_CASES } from './cases.ts';

interface Outcome {
  run: number;
  id: string;
  expected: string;
  verdict: SkepticVerdict;
  pass: boolean;
}

function runsWanted(args: readonly string[]): number {
  const at = args.indexOf('--runs');
  const runs = at < 0 ? 3 : Number(args[at + 1]);
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive whole number');
  return runs;
}

async function main(): Promise<number> {
  const models = agentModels(process.env);
  if (!models.ok) throw new Error(models.error);
  const model = models.models.skepticModel;
  if (model === undefined) throw new Error('set NW_SKEPTIC_MODEL, such as claude-cli:opus');
  const runs = runsWanted(process.argv.slice(2));
  const outDir = join(REPO_ROOT, 'runs', 'skeptic-eval', new Date().toISOString().replaceAll(':', '-'));
  const providers = modelProviders([model], { command: createLocalCommandPort(), env: toolEnv(process.env), cwd: modelCwd() });
  const redactor = createRedactor();
  const outcomes: Outcome[] = [];
  console.log(`Skeptic on ${model}: ${String(SKEPTIC_CASES.length)} cases, ${String(runs)} runs`);
  for (let run = 1; run <= runs; run += 1) {
    const skeptic = createSkeptic({ model, providers, onReview: (record) => saveReview(join(outDir, `run-${String(run)}`), redactor, record) });
    const verdicts = await Promise.all(SKEPTIC_CASES.map(async (entry) => ({ entry, verdict: await skeptic.review({ ...entry.request, ticket: { ...entry.request.ticket, id: entry.id } }) })));
    for (const { entry, verdict } of verdicts) {
      const pass = verdict.verdict === entry.expected;
      outcomes.push({ run, id: entry.id, expected: entry.expected, verdict, pass });
      console.log(`run ${String(run)}  ${entry.id.padEnd(20)} ${verdict.verdict.padEnd(7)} ${pass ? 'ok  ' : 'FAIL'}  ${verdict.reason}`);
    }
  }
  const passedRuns = Array.from({ length: runs }, (_, index) => outcomes.filter((outcome) => outcome.run === index + 1).every((outcome) => outcome.pass)).filter(Boolean).length;
  await writeFileAtomic(join(outDir, 'results.json'), `${redactor.text(JSON.stringify({ model, runs, passedRuns, outcomes }, null, 2))}\n`);
  console.log(`${String(passedRuns)} of ${String(runs)} runs had every verdict right. Reviews: ${outDir}`);
  return passedRuns === runs ? 0 : 1;
}

main().then(
  (code) => { process.exitCode = code; },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  },
);
