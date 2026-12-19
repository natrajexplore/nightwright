/**
 * The Newcomer score (SPEC section 3): ten fixed tasks per server, each with
 * the right tool and arguments, kept as data in `data/newcomer/<server>.json`.
 * Code scores each choice. It is a model measurement: shown as information,
 * never used as proof.
 *
 * An expected argument is matched by its JSON value:
 * - a string matches a string equal to it, ignoring case and surrounding space;
 * - a number, boolean or null matches only itself;
 * - a list matches a list of the same length, item by item;
 * - an object matches an object having each of its keys, each matching; other keys are allowed;
 * - `{"$contains": ["a", "b"]}` matches a string containing each, ignoring case;
 * - `{"$oneOf": [m1, m2]}` matches what any of them matches.
 * Arguments the task did not ask for are allowed.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPO_ROOT } from '../config/config.ts';
import type { NewcomerChoice, NewcomerPort } from '../ports/agents.ts';

export const TASKS_PER_SERVER = 10;
export const NEWCOMER_TASKS_DIR = join(REPO_ROOT, 'data', 'newcomer');

export interface NewcomerTask {
  id: string;
  task: string;
  expect: { tool: string; arguments: Record<string, unknown> };
}

export interface NewcomerTaskFile {
  server: string;
  tasks: NewcomerTask[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOperator(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((name) => name.startsWith('$'));
}

/** A problem with an expected-argument matcher, or undefined. */
export function matcherProblem(matcher: unknown, where: string): string | undefined {
  if (Array.isArray(matcher)) return matcher.map((item, index) => matcherProblem(item, `${where}[${String(index)}]`)).find((problem) => problem !== undefined);
  if (!isObject(matcher)) return undefined;
  if (!isOperator(matcher)) return Object.entries(matcher).map(([name, item]) => matcherProblem(item, `${where}.${name}`)).find((problem) => problem !== undefined);
  const keys = Object.keys(matcher);
  const contains = matcher['$contains'];
  if (keys.length === 1 && Array.isArray(contains) && contains.length > 0 && contains.every((word) => typeof word === 'string' && word.trim() !== '')) return undefined;
  const oneOf = matcher['$oneOf'];
  if (keys.length === 1 && Array.isArray(oneOf) && oneOf.length > 0) return matcherProblem(oneOf, `${where}.$oneOf`);
  return `${where} is not a valid $contains or $oneOf`;
}

function taskProblem(task: unknown, index: number): string | undefined {
  const where = `tasks[${String(index)}]`;
  if (!isObject(task)) return `${where} is not an object`;
  if (typeof task['id'] !== 'string' || typeof task['task'] !== 'string' || task['task'].trim() === '') return `${where} needs an id and a task`;
  const expect = task['expect'];
  if (!isObject(expect) || typeof expect['tool'] !== 'string' || !isObject(expect['arguments'])) return `${where}.expect needs a tool and arguments`;
  return matcherProblem(expect['arguments'], `${where}.expect.arguments`);
}

/** The task file, checked: the server's name, ten tasks, unique ids, valid matchers. */
export function parseTaskFile(value: unknown, server: string): NewcomerTaskFile {
  if (!isObject(value) || value['server'] !== server) throw new Error(`newcomer tasks for ${server}: the file does not name server ${server}`);
  const tasks = value['tasks'];
  if (!Array.isArray(tasks) || tasks.length !== TASKS_PER_SERVER) throw new Error(`newcomer tasks for ${server}: there must be exactly ${String(TASKS_PER_SERVER)} tasks`);
  const problem = tasks.map((task, index) => taskProblem(task, index)).find((found) => found !== undefined);
  if (problem !== undefined) throw new Error(`newcomer tasks for ${server}: ${problem}`);
  const checked = tasks as NewcomerTask[];
  const ids = checked.map((task) => task.id);
  if (new Set(ids).size !== ids.length) throw new Error(`newcomer tasks for ${server}: task ids repeat`);
  return { server, tasks: checked };
}

export async function loadTaskFile(server: string, dir: string = NEWCOMER_TASKS_DIR): Promise<NewcomerTaskFile> {
  if (!/^[\w-]+$/.test(server)) throw new Error(`not a server name: ${server}`);
  return parseTaskFile(JSON.parse(await readFile(join(dir, `${server}.json`), 'utf8')), server);
}

function matchOperator(expected: Record<string, unknown>, actual: unknown): boolean {
  const contains = expected['$contains'];
  if (Array.isArray(contains)) {
    return typeof actual === 'string' && contains.every((word) => actual.toLowerCase().includes(String(word).toLowerCase()));
  }
  const oneOf = expected['$oneOf'];
  return Array.isArray(oneOf) && oneOf.some((option) => matches(option, actual));
}

/** Whether `actual` matches the expected value, by the rules above. */
export function matches(expected: unknown, actual: unknown): boolean {
  if (typeof expected === 'string') return typeof actual === 'string' && expected.trim().toLowerCase() === actual.trim().toLowerCase();
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => matches(item, actual[index]));
  if (isObject(expected)) {
    if (isOperator(expected)) return matchOperator(expected, actual);
    return isObject(actual) && Object.entries(expected).every(([name, item]) => name in actual && matches(item, actual[name]));
  }
  return expected === actual;
}

export function toolNames(tools: readonly unknown[]): string[] {
  return tools.flatMap((tool) => (isObject(tool) && typeof tool['name'] === 'string' ? [tool['name']] : []));
}

export interface TaskOutcome {
  id: string;
  correct: boolean;
  /** Why, in a few words, from code. */
  why: string;
  choice?: NewcomerChoice;
}

/** Scores one choice against its task and the tools the server actually lists. */
export function scoreChoice(task: NewcomerTask, choice: NewcomerChoice, listed: readonly string[]): TaskOutcome {
  const outcome = (correct: boolean, why: string): TaskOutcome => ({ id: task.id, correct, why, choice });
  if (choice.tool === null) return outcome(false, 'chose no tool');
  if (!listed.includes(choice.tool)) return outcome(false, `chose ${choice.tool}, which the server does not list`);
  if (choice.tool !== task.expect.tool) return outcome(false, `chose ${choice.tool}, not ${task.expect.tool}`);
  if (!matches(task.expect.arguments, choice.arguments)) return outcome(false, `right tool, wrong arguments`);
  return outcome(true, 'right tool and arguments');
}

export interface NewcomerTrial {
  correct: number;
  outcomes: TaskOutcome[];
}

export interface NewcomerScore {
  server: string;
  /** Such as `before` or `after-1`. */
  label: string;
  /** Tasks per trial. */
  total: number;
  trials: NewcomerTrial[];
  /** The median trial's number correct (the lower middle for an even count). */
  median: number;
}

export interface NewcomerRun {
  file: NewcomerTaskFile;
  /** The server's tool list exactly as it sent it. */
  tools: readonly unknown[];
  label: string;
  trials: number;
  newcomer: NewcomerPort;
}

async function runTrial(run: NewcomerRun, trial: number): Promise<NewcomerTrial> {
  const listed = toolNames(run.tools);
  const outcomes: TaskOutcome[] = [];
  for (const task of run.file.tasks) {
    const answer = await run.newcomer.choose({ server: run.file.server, tools: run.tools, taskId: task.id, task: task.task, trial });
    outcomes.push(answer.valid ? scoreChoice(task, answer.choice, listed) : { id: task.id, correct: false, why: `no valid answer: ${answer.problems.join('; ')}` });
  }
  return { correct: outcomes.filter((outcome) => outcome.correct).length, outcomes };
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}

/** Every task, `trials` times, each choice scored by code. */
export async function scoreNewcomer(run: NewcomerRun): Promise<NewcomerScore> {
  if (!Number.isInteger(run.trials) || run.trials < 1) throw new Error('trials must be a positive whole number');
  const trials: NewcomerTrial[] = [];
  for (let trial = 1; trial <= run.trials; trial += 1) trials.push(await runTrial(run, trial));
  return { server: run.file.server, label: run.label, total: run.file.tasks.length, trials, median: median(trials.map((trial) => trial.correct)) };
}

/** "7 of 10, then 9 of 10 (median of 3 trials each)". */
export function scoreLine(before: NewcomerScore, after: NewcomerScore): string {
  const count = (score: NewcomerScore): string => `${String(score.median)} of ${String(score.total)}`;
  const trials = before.trials.length === after.trials.length ? `${String(before.trials.length)} trial${before.trials.length === 1 ? '' : 's'} each` : `${String(before.trials.length)} and ${String(after.trials.length)} trials`;
  const kind = before.trials.length === 1 && after.trials.length === 1 ? '' : 'median of ';
  return `${count(before)}, then ${count(after)} (${kind}${trials})`;
}
