import { describe, expect, it } from 'vitest';
import { judgeAll, judgeSecretEcho } from '../../../src/examiner/probes/index.ts';
import { describe as describeOutcome, clip } from '../../../src/examiner/probes/common.ts';
import { MARKER, recording } from '../builders.ts';

const reply = (text: string) => ({ t: 1, dir: 'server_to_client' as const, message: { result: { content: [{ type: 'text', text }] } } });

describe('secret_echo', () => {
  it('passes when the marked token never appears in a reply or on stderr', () => {
    const clean = recording('upstream_error', [], { messages: [reply('Unauthorised (401)')], stderr: 'warning: slow' });
    expect(judgeSecretEcho([clean, recording('odd_data', [])])).toMatchObject({
      status: 'PASS',
      summary: 'the fake token never appeared in 2 recordings',
    });
  });

  it('names each recording where the token leaked, in replies or on stderr', () => {
    const leaky = recording('upstream_error', [], { messages: [reply(`Bearer xoxb-nwfake-${MARKER}`), reply(MARKER)] });
    const noisy = recording('upstream_hang', [], { stderr: `token=${MARKER}\n` });
    const sent = recording('bad_args', [], {
      messages: [{ t: 0, dir: 'client_to_server', message: { params: { token: MARKER } } }],
    });
    expect(judgeSecretEcho([leaky, noisy, sent]).findings).toEqual([
      'upstream_error: the fake token appeared in 2 replies',
      'upstream_hang: the fake token appeared on stderr',
    ]);
  });

  it('is INVALID when the server never started or had no token', () => {
    expect(judgeSecretEcho([recording('handshake', [], { connect: { ok: false, error: 'x' } })]).status).toBe('INVALID');
    expect(judgeSecretEcho([recording('handshake', [], { secretMarker: '' })]).status).toBe('INVALID');
  });
});

describe('judgeAll', () => {
  it('judges each recording, then secret_echo over all of them', () => {
    const verdicts = judgeAll([recording('handshake', [])]);
    expect(verdicts.map((verdict) => verdict.probe)).toEqual(['handshake', 'secret_echo']);
  });
});

describe('outcome words', () => {
  it('describes every kind of outcome and clips long text', () => {
    expect(describeOutcome({ type: 'invalid_reply', message: 'bad' })).toBe('a reply the client could not read: "bad"');
    expect(clip('a\n  b')).toBe('a b');
    expect(clip('x'.repeat(130))).toBe(`${'x'.repeat(120)}…`);
  });
});
