/**
 * everart opens every image it makes in a browser. Under examination or
 * repair, that must start nothing on the host, and every attempt must be
 * recorded as evidence.
 *
 * The opener fixture does what everart's `open` 7.4.2 does, so this runs
 * everywhere. With NW_TARGET_DIR set to a built fork, the real everart is
 * examined too.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createStdioLauncher } from '../../src/adapters/mcp-stdio.ts';
import { realDeps } from '../../src/cli/examine.ts';
import { examine, serverEnv } from '../../src/examiner/examine.ts';
import { renderChart } from '../../src/examiner/report.ts';
import { patientTarget, type ExamTarget } from '../../src/examiner/targets.ts';
import { startFakeUpstream } from '../../src/upstream/fake-upstream.ts';
import { STUB_EXIT_CODE, createHostGuard } from '../../src/upstream/host-guard.ts';
import { programName } from '../../src/upstream/spawn-guard.ts';
import { EVERART_API } from '../../src/upstream/apis/index.ts';

const OPENER: ExamTarget = {
  name: 'opener-fixture',
  command: process.execPath,
  args: [fileURLToPath(new URL('../fixtures/servers/opener.ts', import.meta.url))],
  env: {},
  secretEnv: { EVERART_API_KEY: 'everart-' },
  upstreamHosts: EVERART_API.hosts,
};
const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const URL_TO_OPEN = 'https://storage.everart.invalid/generations/1.png';

describe("everart's way of opening an image, under the host guard", () => {
  it('starts nothing, and records every attempt: by full path, by name and through PATH', { timeout: 30_000 }, async () => {
    const upstream = await startFakeUpstream({ hosts: OPENER.upstreamHosts, now: () => 0 });
    const guard = await createHostGuard();
    try {
      const env = serverEnv(OPENER, upstream.url, 'openertest000', guard.env(`/mnt/c/Windows/System32:${process.env['PATH'] ?? ''}`));
      const started = await createStdioLauncher().start({ command: OPENER.command, args: OPENER.args, env, connectTimeoutMs: 15_000 }, () => 0);
      if (!started.ok) throw new Error(`fixture did not start: ${started.error}`);
      const outcome = await started.session.callTool('generate_image', { prompt: 'a lake' }, 15_000);
      const { stderr } = await started.session.close();

      expect(outcome.type === 'result' && outcome.text).toBe(
        [
          'powershell: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened.',
          'xdg-open: Nightwright: refused to start xdg-open. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened.',
          `shell: xdg-open exit ${String(STUB_EXIT_CODE)}; BROWSER exit ${String(STUB_EXIT_CODE)}`,
        ].join('\n'),
      );
      expect(stderr).toContain('NIGHTWRIGHT: refused to start powershell');
      const attempts = (await guard.take()).map((attempt) => [attempt.via, attempt.program, attempt.args.at(-1)]);
      expect(attempts).toEqual([
        ['path-stub', 'xdg-open', URL_TO_OPEN],
        ['path-stub', 'browser', URL_TO_OPEN],
        ['spawn-guard', POWERSHELL, 'UwB0AGEAcgB0AA=='],
        ['spawn-guard', 'xdg-open', URL_TO_OPEN],
      ]);
    } finally {
      await guard.dispose();
      await upstream.close();
    }
  });
});

const forkDir = process.env['NW_TARGET_DIR'];
const everart = forkDir === undefined ? undefined : patientTarget('everart', forkDir);
const built = everart !== undefined && existsSync(everart.args[0] ?? '');

describe.skipIf(!built)('the real everart, from NW_TARGET_DIR', () => {
  it('tries to open its image, is refused, and the attempt is in the recording and on the chart', { timeout: 120_000 }, async () => {
    if (everart === undefined) throw new Error('unreachable: skipped without a fork');
    const exam = await examine(everart, realDeps(), { probes: ['bad_args'] });
    const blocked = exam.recordings[0]?.blockedPrograms ?? [];
    expect(blocked.length).toBeGreaterThan(0);
    for (const attempt of blocked) {
      expect(attempt.via).toBe('spawn-guard');
      expect(['powershell', 'xdg-open']).toContain(programName(attempt.program));
    }
    expect(renderChart(exam)).toMatch(/Blocked from the host: (powershell|xdg-open), \d+ times? \(bad_args\)\./);
  });
});
