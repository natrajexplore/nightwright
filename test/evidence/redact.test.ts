import { describe, expect, it } from 'vitest';
import { MIN_SECRET_LENGTH, REDACTED, createRedactor, isSecretName, secretsFromEnv } from '../../src/evidence/redact.ts';

// Token-shaped strings are built at run time so no file holds one.
const github = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
const slack = ['xo', 'xb-', '1234567890-abcdefghijkl'].join('');
const sonar = ['sq', 'p_', '0123456789abcdef0123456789abcdef'].join('');
const anthropic = ['sk', '-ant-', 'api03-abcdefghijklmnopqrstuvwxyz'].join('');
const aws = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');

describe('redactor', () => {
  it('removes the literal secrets it was given, longest first', () => {
    const redactor = createRedactor(['hunter2-long-secret', 'hunter2-long-secret-plus']);
    expect(redactor.text('a hunter2-long-secret-plus b hunter2-long-secret')).toBe(`a ${REDACTED} b ${REDACTED}`);
  });

  it(`ignores literal secrets shorter than ${String(MIN_SECRET_LENGTH)} characters`, () => {
    expect(createRedactor(['abc', '']).text('abc stays')).toBe('abc stays');
  });

  it('removes token shapes it was never told about', () => {
    const redactor = createRedactor();
    for (const token of [github, slack, sonar, anthropic, aws]) {
      expect(redactor.text(`before ${token} after`)).toBe(`before ${REDACTED} after`);
    }
  });

  it('removes credentials from headers, URLs and query strings', () => {
    const redactor = createRedactor();
    expect(redactor.text('Authorization: Bearer abc.def.ghi-123')).toBe(`Authorization: Bearer ${REDACTED}`);
    const userinfo = ['nw-user', 'fake-pass'].join(':');
    expect(redactor.text(`https://${userinfo}@example.test/x`)).toBe(`https://${REDACTED}@example.test/x`);
    expect(redactor.text('GET /api?channel=c1&token=abcdef123&x=1')).toBe(`GET /api?channel=c1&token=${REDACTED}&x=1`);
  });

  it('leaves ordinary text alone', () => {
    const text = 'slack: every call hangs forever (secret_echo PASS, 7 probes)';
    expect(createRedactor(['not-in-there']).text(text)).toBe(text);
  });

  it('redacts nested values, keys, and fields whose names say they are secret', () => {
    const redactor = createRedactor(['the-real-value-1']);
    const detail = {
      SLACK_BOT_TOKEN: 'anything',
      accessToken: 'x',
      empty_token: '',
      tokenCount: 12,
      secret_echo: 'PASS',
      list: ['ok', 'the-real-value-1', null, true],
      nested: { password: 'p', note: `uses ${github}` },
      'the-real-value-1': 'key was secret',
    };
    expect(redactor.value(detail)).toEqual({
      SLACK_BOT_TOKEN: REDACTED,
      accessToken: REDACTED,
      empty_token: '',
      tokenCount: 12,
      secret_echo: 'PASS',
      list: ['ok', REDACTED, null, true],
      nested: { password: REDACTED, note: `uses ${REDACTED}` },
      [REDACTED]: 'key was secret',
    });
  });

  it('knows which names hold secrets', () => {
    for (const name of ['GITHUB_TOKEN', 'SONAR_TOKEN', 'client_secret', 'apiKey', 'API_KEY', 'Authorization', 'DB_PASSWORD']) {
      expect(isSecretName(name), name).toBe(true);
    }
    for (const name of ['PATH', 'HOME', 'secret_echo', 'tokens', 'maxTokens', 'NW_TARGET_REPO']) {
      expect(isSecretName(name), name).toBe(false);
    }
  });

  it('collects the values of secret environment variables only', () => {
    expect(secretsFromEnv({ GITHUB_TOKEN: 'g-value-123', PATH: '/usr/bin', SONAR_TOKEN: undefined })).toEqual(['g-value-123']);
  });
});
