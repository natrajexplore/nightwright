import type { Recording, SessionProbe, Verdict } from '../types.ts';
import { judgeBadArgs } from './bad-args.ts';
import { judgeHandshake } from './handshake.ts';
import { judgeOddData } from './odd-data.ts';
import { judgeSecretEcho } from './secret-echo.ts';
import { judgeUpstreamError, judgeUpstreamHang, judgeUpstreamHtml } from './upstream.ts';

export const JUDGES: Readonly<Record<SessionProbe, (recording: Recording) => Verdict>> = {
  handshake: judgeHandshake,
  bad_args: judgeBadArgs,
  upstream_error: judgeUpstreamError,
  upstream_html: judgeUpstreamHtml,
  upstream_hang: judgeUpstreamHang,
  odd_data: judgeOddData,
};

/** One verdict per recording, in order, then secret_echo over all of them. */
export function judgeAll(recordings: readonly Recording[]): Verdict[] {
  return [...recordings.map((recording) => JUDGES[recording.probe](recording)), judgeSecretEcho(recordings)];
}

export { judgeBadArgs, judgeHandshake, judgeOddData, judgeSecretEcho, judgeUpstreamError, judgeUpstreamHang, judgeUpstreamHtml };
