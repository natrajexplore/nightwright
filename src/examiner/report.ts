/** The patient's chart for the terminal, and the recordings on disk. */
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Examination } from './examine.ts';

const NAME_WIDTH = 16;

export function renderChart(exam: Examination): string {
  const lines = [`Patient: ${exam.server}`, ''];
  for (const verdict of exam.verdicts) {
    lines.push(`  ${verdict.probe.padEnd(NAME_WIDTH)}${verdict.status.padEnd(9)}${verdict.summary}`);
    for (const finding of verdict.findings.slice(1)) {
      lines.push(`  ${''.padEnd(NAME_WIDTH + 9)}${finding}`);
    }
  }
  const passed = exam.verdicts.filter((verdict) => verdict.status === 'PASS').length;
  lines.push('', `${String(passed)} of ${String(exam.verdicts.length)} probes passed.`);
  if (exam.verdicts.some((verdict) => verdict.status === 'INVALID')) {
    lines.push('INVALID: the examination could not judge every probe. See the findings above.');
  }
  return `${lines.join('\n')}\n`;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const temp = `${path}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, path);
}

/** Writes one JSON file per probe recording, plus verdicts.json. Safe to run twice. */
export async function saveExamination(dir: string, exam: Examination): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const paths: string[] = [];
  for (const recording of exam.recordings) {
    const path = join(dir, `${recording.probe}.json`);
    await writeJson(path, recording);
    paths.push(path);
  }
  const verdictsPath = join(dir, 'verdicts.json');
  await writeJson(verdictsPath, { server: exam.server, verdicts: exam.verdicts });
  paths.push(verdictsPath);
  return paths;
}
