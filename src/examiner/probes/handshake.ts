import { asRecord } from '../schema-args.ts';
import type { Recording, Verdict } from '../types.ts';
import { describe, fromFindings, precheck } from './common.ts';

function schemaFindings(name: string, schema: unknown): string[] {
  const record = asRecord(schema);
  if (record?.['type'] !== 'object') return [`${name}: inputSchema is not an object schema`];
  const findings: string[] = [];
  const properties = record['properties'];
  const propertyRecord = asRecord(properties);
  if (properties !== undefined && !propertyRecord) findings.push(`${name}: inputSchema.properties is not an object`);
  for (const [key, value] of Object.entries(propertyRecord ?? {})) {
    if (!asRecord(value)) findings.push(`${name}: property '${key}' has no schema`);
  }
  const required = record['required'];
  if (required !== undefined && !Array.isArray(required)) {
    findings.push(`${name}: inputSchema.required is not a list`);
  }
  for (const key of Array.isArray(required) ? (required as unknown[]) : []) {
    if (typeof key !== 'string' || !(key in (propertyRecord ?? {}))) {
      findings.push(`${name}: required field '${String(key)}' is not a declared property`);
    }
  }
  return findings;
}

function toolFindings(entry: unknown, index: number, seen: Set<string>): string[] {
  const tool = asRecord(entry);
  const name = tool?.['name'];
  if (typeof name !== 'string' || name === '') return [`tool ${String(index + 1)} has no name`];
  const findings: string[] = [];
  if (seen.has(name)) findings.push(`${name}: listed twice`);
  seen.add(name);
  const description = tool?.['description'];
  if (typeof description !== 'string' || description.trim() === '') findings.push(`${name}: no description`);
  return [...findings, ...schemaFindings(name, tool?.['inputSchema'])];
}

/** Connects, lists tools: every tool has a valid schema and a description. */
export function judgeHandshake(recording: Recording): Verdict {
  const early = precheck(recording);
  if (early) return early;
  const listing = recording.steps.find((step) => step.variant === 'initial');
  if (listing?.outcome.type !== 'result') {
    const what = listing ? describe(listing.outcome) : 'nothing';
    return fromFindings('handshake', [`tools/list gave ${what}`], '');
  }
  if (recording.tools.length === 0) return fromFindings('handshake', ['the server lists no tools'], '');
  const seen = new Set<string>();
  const findings = recording.tools.flatMap((tool, index) => toolFindings(tool, index, seen));
  return fromFindings('handshake', findings, `${String(recording.tools.length)} tools, all described with valid schemas`);
}
