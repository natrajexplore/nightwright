/**
 * One question to one judging agent (Triage, the Skeptic, the Newcomer), as
 * an Omega workflow of one agent step with no tools. Code checks the answer;
 * an answer that fails the check gets one retry, told why, and no more.
 *
 * Each question runs on a fresh runtime, so nothing one answer saw (no
 * memory, no learning) reaches the next.
 */
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, agentStep, defineWorkflow, type AgentSpec, type ProviderRegistry } from '@future-agi/omega-core';

/** The most answers code reads for one question: the first, and one retry. */
export const MAX_ANSWERS = 2;

export interface AgentDefinition {
  id: string;
  name: string;
  /** The system instructions. */
  instructions: string;
  /** The provider id agents name in `model`: the model string from configuration. */
  model: string;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; problem: string };

export type CheckedAnswer<T> =
  | { ok: true; value: T; answers: string[]; problems: string[] }
  | { ok: false; answers: string[]; problems: string[] };

export class AgentCallError extends Error {
  constructor(agent: string, detail: string) {
    super(`${agent} did not answer: ${detail}`);
    this.name = 'AgentCallError';
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The agent as an Omega spec, offered no tool at all. */
export function agentSpec(agent: AgentDefinition): AgentSpec {
  return { id: agent.id, name: agent.name, instructions: agent.instructions, model: agent.model, tools: [] };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => (isObject(part) && part['type'] === 'text' && typeof part['text'] === 'string' ? part['text'] : ''))
    .join('');
}

/** Runs the agent's one step on `input` and returns its answer text. A provider failure throws. */
export async function askAgent(agent: AgentDefinition, providers: ProviderRegistry, input: string, sessionId: string): Promise<string> {
  const { workflow } = defineWorkflow({
    id: `nightwright-${agent.id}`,
    name: agent.name,
    steps: [agentStep(agent.id, agentSpec(agent), { inline: true })],
  });
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers, tools: new ToolRegistry() }), journal: false });
  const output = await runner.run(workflow, { input, sessionId });
  const step = output.steps.find((entry) => entry.nodeId === agent.id);
  if (step?.status !== 'succeeded') throw new AgentCallError(agent.name, step?.error ?? `the workflow ended ${output.status}`);
  return textOf(isObject(step.output) ? step.output['content'] : undefined);
}

function retryInput(input: string, problem: string): string {
  return `${input}\n\nYour previous answer was not accepted: ${problem}. Answer again with only the JSON object your instructions describe.`;
}

export interface CheckedQuestion<T> {
  agent: AgentDefinition;
  providers: ProviderRegistry;
  input: string;
  sessionId: string;
  check: (answer: string) => Checked<T>;
}

/** Asks, checks the answer by code, and asks once more if it fails the check. */
export async function askChecked<T>(question: CheckedQuestion<T>): Promise<CheckedAnswer<T>> {
  const answers: string[] = [];
  const problems: string[] = [];
  for (let attempt = 1; attempt <= MAX_ANSWERS; attempt += 1) {
    const input = attempt === 1 ? question.input : retryInput(question.input, problems.at(-1) ?? '');
    const answer = await askAgent(question.agent, question.providers, input, `${question.sessionId}-${String(attempt)}`);
    answers.push(answer);
    const checked = question.check(answer);
    if (checked.ok) return { ok: true, value: checked.value, answers, problems };
    problems.push(checked.problem);
  }
  return { ok: false, answers, problems };
}

/** The answer without one Markdown code fence around it, if it has one. */
function unfenced(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```') || trimmed.length < 6) return trimmed;
  const firstLine = trimmed.indexOf('\n');
  if (firstLine < 0) return trimmed;
  return trimmed.slice(firstLine + 1, -3).trim();
}

/** The answer as one JSON object, and nothing else. */
export function parseJsonObject(text: string): Checked<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(unfenced(text));
  } catch {
    return { ok: false, problem: 'the answer is not JSON' };
  }
  if (!isObject(value)) return { ok: false, problem: 'the answer is not a JSON object' };
  return { ok: true, value };
}

/** A problem when `value` has a key outside `allowed`. */
export function extraKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): string | undefined {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  return extra.length === 0 ? undefined : `${where} has unexpected keys: ${extra.join(', ')}`;
}

/** A non-empty string of at most `limit` characters, or a problem. */
export function boundedText(value: unknown, limit: number, where: string): Checked<string> {
  if (typeof value !== 'string' || value.trim() === '') return { ok: false, problem: `${where} is not a non-empty string` };
  if (value.length > limit) return { ok: false, problem: `${where} is longer than ${String(limit)} characters` };
  return { ok: true, value: value.trim() };
}
