/** The patient's chart for the terminal, and the recordings on disk. */
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capStrings } from '../evidence/cap.ts';
import { programName } from '../upstream/spawn-guard.ts';
import type { Examination } from './examine.ts';
import type { Recording } from './types.ts';

/**
 * The longest string a saved recording keeps, in characters. The probes judge
 * the full recording first; only the copy on disk is cut, so a 2.8 MB body
 * does not make a night's logs too big to commit.
 */
export const BODY_LIMIT_CHARS = 16_384;

/** The recording as saved: long strings cut, and every cut listed with its length and SHA-256. */
export function capRecording(recording: Recording, limit = BODY_LIMIT_CHARS): Recording {
  const { value, truncations } = capStrings(recording, limit);
  return { ...value, bodyLimitChars: limit, truncations };
}

const NAME_WIDTH = 16;

/** One line per program the server tried to start on the host: how often, and in which probes. */
export function blockedLines(exam: Examination): string[] {
  const seen = new Map<string, { count: number; probes: Set<string> }>();
  for (const recording of exam.recordings) {
    for (const attempt of recording.blockedPrograms ?? []) {
      const name = programName(attempt.program);
      const entry = seen.get(name) ?? { count: 0, probes: new Set<string>() };
      entry.count += 1;
      entry.probes.add(recording.probe);
      seen.set(name, entry);
    }
  }
  return [...seen].map(
    ([name, entry]) => `Blocked from the host: ${name}, ${String(entry.count)} ${entry.count === 1 ? 'time' : 'times'} (${[...entry.probes].join(', ')}).`,
  );
}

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
  const blocked = blockedLines(exam);
  if (blocked.length > 0) lines.push(...blocked, 'Each blocked attempt is in its probe\'s recording, under blockedPrograms.');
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

/** Writes one JSON file per probe recording, long bodies cut, plus verdicts.json. Safe to run twice. */
export async function saveExamination(dir: string, exam: Examination, limit = BODY_LIMIT_CHARS): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const paths: string[] = [];
  for (const recording of exam.recordings) {
    const path = join(dir, `${recording.probe}.json`);
    await writeJson(path, capRecording(recording, limit));
    paths.push(path);
  }
  const verdictsPath = join(dir, 'verdicts.json');
  await writeJson(verdictsPath, { server: exam.server, verdicts: exam.verdicts });
  paths.push(verdictsPath);
  return paths;
}
