import { describe, expect, it } from 'vitest';
import {
  UNKNOWN_ARGUMENT,
  asRecord,
  badCalls,
  parseTools,
  sampleValue,
  schemaType,
  validArgs,
  wrongValue,
  type ToolInfo,
} from '../../src/examiner/schema-args.ts';

const TOOL: ToolInfo = {
  name: 'post',
  properties: { channel: { type: 'string' }, count: { type: 'integer', minimum: 3 }, pin: { type: 'boolean' } },
  required: ['channel', 'count'],
};

describe('asRecord', () => {
  it('accepts plain objects only', () => {
    expect(asRecord({ a: 1 })).toEqual({ a: 1 });
    expect(asRecord([1])).toBeUndefined();
    expect(asRecord(null)).toBeUndefined();
    expect(asRecord('x')).toBeUndefined();
  });
});

describe('parseTools', () => {
  it('reads names, properties and required fields, and skips tools without a name', () => {
    const tools = parseTools([
      { name: 'a', inputSchema: { type: 'object', properties: { x: { type: 'string' }, y: 5 }, required: ['x', 7] } },
      { name: '' },
      { description: 'no name' },
      'junk',
      { name: 'b' },
    ]);
    expect(tools).toEqual([
      { name: 'a', properties: { x: { type: 'string' }, y: {} }, required: ['x'] },
      { name: 'b', properties: {}, required: [] },
    ]);
  });
});

describe('sample and wrong values', () => {
  it('reads the first declared type', () => {
    expect(schemaType({ type: 'string' })).toBe('string');
    expect(schemaType({ type: ['integer', 'null'] })).toBe('integer');
    expect(schemaType({})).toBeUndefined();
  });

  it('builds a plausible value for each type', () => {
    expect(sampleValue({ type: 'string' })).toBe('nightwright');
    expect(sampleValue({})).toBe('nightwright');
    expect(sampleValue({ enum: ['b', 'c'] })).toBe('b');
    expect(sampleValue({ type: 'number' })).toBe(1);
    expect(sampleValue({ type: 'integer', minimum: 2.5 })).toBe(3);
    expect(sampleValue({ type: 'boolean' })).toBe(true);
    expect(sampleValue({ type: 'array' })).toEqual([]);
    expect(sampleValue({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] })).toEqual({ id: 'nightwright' });
  });

  it('builds a value of the wrong type, or nothing when no type is declared', () => {
    expect(typeof wrongValue({ type: 'string' })).toBe('number');
    expect(typeof wrongValue({ type: 'number' })).toBe('string');
    expect(typeof wrongValue({ type: 'integer' })).toBe('string');
    expect(typeof wrongValue({ type: 'boolean' })).toBe('string');
    expect(typeof wrongValue({ type: 'array' })).toBe('string');
    expect(typeof wrongValue({ type: 'object' })).toBe('string');
    expect(wrongValue({})).toBeUndefined();
  });
});

describe('validArgs and badCalls', () => {
  it('fills in only the required fields', () => {
    expect(validArgs(TOOL)).toEqual({ channel: 'nightwright', count: 3 });
  });

  it('makes a missing, a wrong-typed and an unknown call', () => {
    expect(badCalls(TOOL)).toEqual([
      { variant: 'missing', field: 'channel', args: { count: 3 } },
      { variant: 'wrong_type', field: 'channel', args: { channel: 12345, count: 3 } },
      { variant: 'unknown', field: UNKNOWN_ARGUMENT, args: { channel: 'nightwright', count: 3, [UNKNOWN_ARGUMENT]: 'nightwright' } },
    ]);
  });

  it('uses an optional typed field when no required one has a type, and skips what it cannot build', () => {
    const tool: ToolInfo = { name: 't', properties: { a: {}, b: { type: 'boolean' } }, required: ['a'] };
    expect(badCalls(tool).map((bad) => [bad.variant, bad.field])).toEqual([
      ['missing', 'a'],
      ['wrong_type', 'b'],
      ['unknown', UNKNOWN_ARGUMENT],
    ]);
    expect(badCalls({ name: 'none', properties: {}, required: [] }).map((bad) => bad.variant)).toEqual(['unknown']);
  });
});
