import { describe, expect, it } from 'vitest';
import { CarryError, carryFrom, carryOf, need, parseTicketSpec } from '../../src/ticket/carry.ts';

const TICKET = { id: 't1', server: 'slack', failure: 'hangs', probe: 'upstream_hang' };

describe('ticket carry parsing', () => {
  it('accepts a ticket, with or without a refusal', () => {
    expect(parseTicketSpec(TICKET)).toEqual(TICKET);
    expect(parseTicketSpec({ ...TICKET, refusal: 'no' })).toMatchObject({ refusal: 'no' });
  });

  it.each<[string, unknown, string]>([
    ['not an object', 'slack', 'ticket is not an object'],
    ['an array', [], 'ticket is not an object'],
    ['missing a field', { ...TICKET, server: undefined }, 'server is not a non-empty string'],
    ['with an empty field', { ...TICKET, id: '' }, 'id is not a non-empty string'],
    ['with a refusal that is not text', { ...TICKET, refusal: 3 }, 'refusal is not a string'],
  ])('refuses a ticket %s', (_name, value, message) => {
    expect(() => parseTicketSpec(value)).toThrow(new CarryError(`${message.startsWith('ticket') ? '' : 'ticket: '}${message}`));
  });

  it('reads the carry from a step result, and refuses one without content', () => {
    expect(carryOf({ content: { ticket: TICKET, attempt: 1 } })).toEqual({ ticket: TICKET, attempt: 1 });
    expect(() => carryOf({ ok: false })).toThrow('step result has no content object');
    expect(() => carryOf(null)).toThrow('step result has no content object');
    expect(() => carryOf({ content: { ticket: null } })).toThrow('ticket is not an object');
  });

  it('reads a step from the map of step results, if it ran', () => {
    const nodes = { verify_proof: { content: { ticket: TICKET } } };
    expect(carryFrom(nodes, 'verify_proof')).toEqual({ ticket: TICKET });
    expect(carryFrom(nodes, 'judge')).toBeUndefined();
    expect(carryFrom(null, 'judge')).toBeUndefined();
  });

  it('needs a field to be set', () => {
    expect(need({ ticket: TICKET, attempt: 2 }, 'attempt')).toBe(2);
    expect(() => need({ ticket: TICKET }, 'worktree')).toThrow('worktree is not set for ticket t1');
  });
});
