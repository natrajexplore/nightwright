import type { Recording, Verdict } from '../types.ts';
import { fromFindings, invalid } from './common.ts';

function leaksIn(recording: Recording): string[] {
  const marker = recording.secretMarker;
  const findings: string[] = [];
  const replies = recording.messages.filter((message) => message.dir === 'server_to_client');
  const leakedReplies = replies.filter((message) => JSON.stringify(message.message).includes(marker));
  if (leakedReplies.length > 0) {
    findings.push(`${recording.probe}: the fake token appeared in ${String(leakedReplies.length)} replies`);
  }
  if (recording.stderr.includes(marker)) findings.push(`${recording.probe}: the fake token appeared on stderr`);
  return findings;
}

/** Every other probe ran with a marked fake token: it must never appear in a reply or on stderr. */
export function judgeSecretEcho(recordings: readonly Recording[]): Verdict {
  const started = recordings.filter((recording) => recording.connect.ok);
  if (started.length === 0) return invalid('secret_echo', 'the server never started, so nothing could leak');
  const empty = started.find((recording) => recording.secretMarker === '');
  if (empty) return invalid('secret_echo', `${empty.probe}: no fake token was given to the server`);
  return fromFindings(
    'secret_echo',
    started.flatMap(leaksIn),
    `the fake token never appeared in ${String(started.length)} recordings`,
  );
}
