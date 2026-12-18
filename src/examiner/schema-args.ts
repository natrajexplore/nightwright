/**
 * Reads tool input schemas and builds arguments from them: valid ones, and the
 * deliberately bad ones the bad_args probe sends. Pure functions only.
 */

export type JsonRecord = Record<string, unknown>;

export interface ToolInfo {
  name: string;
  properties: Record<string, JsonRecord>;
  required: string[];
}

export const UNKNOWN_ARGUMENT = 'nw_unknown_argument';
const SAMPLE_STRING = 'nightwright';

export function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function propertyMap(schema: JsonRecord | undefined): Record<string, JsonRecord> {
  const result: Record<string, JsonRecord> = {};
  for (const [key, value] of Object.entries(asRecord(schema?.['properties']) ?? {})) {
    result[key] = asRecord(value) ?? {};
  }
  return result;
}

/** The tools in a tools/list reply that have a name; anything else is skipped. */
export function parseTools(raw: readonly unknown[]): ToolInfo[] {
  const tools: ToolInfo[] = [];
  for (const entry of raw) {
    const tool = asRecord(entry);
    const name = tool?.['name'];
    if (typeof name !== 'string' || name === '') continue;
    const schema = asRecord(tool?.['inputSchema']);
    tools.push({ name, properties: propertyMap(schema), required: stringList(schema?.['required']) });
  }
  return tools;
}

/** The first type a property schema declares, if any. */
export function schemaType(schema: JsonRecord): string | undefined {
  const type = schema['type'];
  if (typeof type === 'string') return type;
  return stringList(type)[0];
}

function sampleNumber(schema: JsonRecord): number {
  const minimum = schema['minimum'];
  return typeof minimum === 'number' && minimum > 1 ? Math.ceil(minimum) : 1;
}

/** A plausible valid value for a property schema. */
export function sampleValue(schema: JsonRecord): unknown {
  const options = schema['enum'];
  if (Array.isArray(options) && options.length > 0) return options[0];
  switch (schemaType(schema)) {
    case 'number':
    case 'integer':
      return sampleNumber(schema);
    case 'boolean':
      return true;
    case 'array':
      return [];
    case 'object':
      return validArgs({ name: '', properties: propertyMap(schema), required: stringList(schema['required']) });
    default:
      return SAMPLE_STRING;
  }
}

/** A value of the wrong type for a property schema, or undefined if it declares no type. */
export function wrongValue(schema: JsonRecord): unknown {
  switch (schemaType(schema)) {
    case 'string':
      return 12345;
    case 'number':
    case 'integer':
      return 'not-a-number';
    case 'boolean':
      return 'not-a-boolean';
    case 'array':
      return 'not-an-array';
    case 'object':
      return 'not-an-object';
    default:
      return undefined;
  }
}

/** Arguments with every required property set to a plausible value. */
export function validArgs(tool: ToolInfo): JsonRecord {
  const args: JsonRecord = {};
  for (const key of tool.required) {
    args[key] = sampleValue(tool.properties[key] ?? {});
  }
  return args;
}

export interface BadCall {
  variant: 'missing' | 'wrong_type' | 'unknown';
  field: string;
  args: JsonRecord;
}

function withoutKey(args: JsonRecord, key: string): JsonRecord {
  return Object.fromEntries(Object.entries(args).filter(([name]) => name !== key));
}

function wrongTypeCall(tool: ToolInfo, valid: JsonRecord): BadCall | undefined {
  const optional = Object.keys(tool.properties).filter((key) => !tool.required.includes(key));
  for (const key of [...tool.required, ...optional]) {
    const value = wrongValue(tool.properties[key] ?? {});
    if (value !== undefined) return { variant: 'wrong_type', field: key, args: { ...valid, [key]: value } };
  }
  return undefined;
}

/** The bad calls for one tool: a missing required field, a wrong type, an unknown field. */
export function badCalls(tool: ToolInfo): BadCall[] {
  const valid = validArgs(tool);
  const calls: BadCall[] = [];
  const firstRequired = tool.required[0];
  if (firstRequired !== undefined) {
    calls.push({ variant: 'missing', field: firstRequired, args: withoutKey(valid, firstRequired) });
  }
  const wrong = wrongTypeCall(tool, valid);
  if (wrong) calls.push(wrong);
  calls.push({ variant: 'unknown', field: UNKNOWN_ARGUMENT, args: { ...valid, [UNKNOWN_ARGUMENT]: SAMPLE_STRING } });
  return calls;
}
