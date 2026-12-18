import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Examination } from '../../src/examiner/examine.ts';
import { BODY_LIMIT_CHARS, capRecording, saveExamination } from '../../src/examiner/report.ts';
import type { Recording } from '../../src/examiner/types.ts';
import { call, recording, result } from './builders.ts';

/** The size of the fake upstream's large body, as the odd_data probe sees it. */
const LARGE = 'x'.repeat(2_877_789);
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function oddData(): Recording {
  const steps = Array.from({ length: 8 }, (_, index) => call({ kind: 'large' }, result(LARGE), { tool: `tool_${String(index)}` }));
  const messages = steps.map((_, index) => ({
    t: index,
    dir: 'server_to_client' as const,
    message: { jsonrpc: '2.0', id: index, result: { content: [{ type: 'text', text: LARGE }] } },
  }));
  return recording('odd_data', steps, { messages });
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nw-report-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('capRecording', () => {
  it('cuts each large body, keeping its length and SHA-256, and says so in the recording', () => {
    const capped = capRecording(oddData());
    expect(capped.bodyLimitChars).toBe(BODY_LIMIT_CHARS);
    expect(capped.truncations).toHaveLength(16);
    expect(capped.truncations?.[0]).toEqual({ path: '$.steps[1].outcome.text', length: LARGE.length, sha256: sha(LARGE), kept: BODY_LIMIT_CHARS });
    expect(capped.truncations?.map((cut) => cut.path)).toContain('$.messages[7].message.result.content[0].text');
    const outcome = capped.steps[1]?.outcome;
    expect(outcome?.type === 'result' && outcome.text).toContain(`kept ${String(BODY_LIMIT_CHARS)} of ${String(LARGE.length)} characters; sha256 ${sha(LARGE)}`);
  });

  it('cuts nothing in a small recording, and still says what the limit was', () => {
    const small = recording('handshake', [call({ kind: 'ok' }, result('{"ok":true}'))]);
    expect(capRecording(small)).toEqual({ ...small, bodyLimitChars: BODY_LIMIT_CHARS, truncations: [] });
  });
});

describe('saveExamination', () => {
  it('writes the cut recording, well under a megabyte, while the probes judged the full one', async () => {
    const exam: Examination = {
      server: 'slack',
      recordings: [oddData()],
      verdicts: [{ probe: 'odd_data', status: 'FAIL', summary: 'returned 2877789 characters', findings: [] }],
      pids: [],
    };
    const paths = await saveExamination(dir, exam);
    expect(paths).toEqual([join(dir, 'odd_data.json'), join(dir, 'verdicts.json')]);
    expect((await stat(join(dir, 'odd_data.json'))).size).toBeLessThan(1_000_000);
    const saved = JSON.parse(await readFile(join(dir, 'odd_data.json'), 'utf8')) as Recording;
    expect(saved.truncations).toHaveLength(16);
    const firstOutcome = exam.recordings[0]?.steps[1]?.outcome;
    expect(firstOutcome?.type === 'result' && firstOutcome.text.length).toBe(LARGE.length);
  });
});
