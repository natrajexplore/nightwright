import { readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { NewcomerAnswer, NewcomerPort, NewcomerRequest } from '../../src/ports/agents.ts';
import {
  NEWCOMER_TASKS_DIR,
  TASKS_PER_SERVER,
  loadTaskFile,
  matcherProblem,
  matches,
  median,
  parseTaskFile,
  scoreChoice,
  scoreLine,
  scoreNewcomer,
  toolNames,
  type NewcomerScore,
  type NewcomerTask,
} from '../../src/newcomer/score.ts';

const PATIENTS = ['slack', 'gitlab', 'github', 'google-maps', 'brave-search', 'everart'];

const TASK: NewcomerTask = { id: 't1', task: 'Last 5 messages in C1', expect: { tool: 'history', arguments: { channel_id: 'C1', limit: 5 } } };

function taskFile(count = TASKS_PER_SERVER) {
  return { server: 's', tasks: Array.from({ length: count }, (_, index) => ({ ...TASK, id: `t${String(index)}` })) };
}

describe('the task files', () => {
  it('has ten tasks for each patient, and no other file', async () => {
    const files = (await readdir(NEWCOMER_TASKS_DIR)).sort((a, b) => a.localeCompare(b));
    expect(files).toEqual(PATIENTS.map((server) => `${server}.json`).sort((a, b) => a.localeCompare(b)));
    for (const server of PATIENTS) {
      const file = await loadTaskFile(server);
      expect(file.tasks).toHaveLength(10);
      expect(new Set(file.tasks.map((task) => task.expect.tool)).size).toBeGreaterThan(0);
    }
  });

  it('refuses a server name that is not one', async () => {
    await expect(loadTaskFile('../secrets')).rejects.toThrow('not a server name');
  });
});

describe('parseTaskFile', () => {
  it.each([
    ['another server', { ...taskFile(), server: 'other' }, 'does not name server s'],
    ['nine tasks', taskFile(9), 'exactly 10 tasks'],
    ['a task with no text', { server: 's', tasks: [...taskFile(9).tasks, { id: 'x', task: ' ', expect: TASK.expect }] }, 'tasks[9] needs an id and a task'],
    ['a task that is not an object', { server: 's', tasks: [...taskFile(9).tasks, 'x'] }, 'tasks[9] is not an object'],
    ['a task with no expected tool', { server: 's', tasks: [...taskFile(9).tasks, { id: 'x', task: 'y', expect: { arguments: {} } }] }, 'tasks[9].expect needs a tool and arguments'],
    ['a bad matcher', { server: 's', tasks: [...taskFile(9).tasks, { id: 'x', task: 'y', expect: { tool: 't', arguments: { a: { $contains: [] } } } }] }, 'tasks[9].expect.arguments.a is not a valid $contains or $oneOf'],
    ['repeated ids', { server: 's', tasks: [...taskFile(9).tasks, { ...TASK, id: 't0' }] }, 'task ids repeat'],
  ])('refuses %s', (_name, value, message) => {
    expect(() => parseTaskFile(value, 's')).toThrow(message);
  });
});

describe('matches', () => {
  it('compares strings ignoring case and surrounding space, and other values exactly', () => {
    expect(matches('C1', ' c1 ')).toBe(true);
    expect(matches('C1', 'C2')).toBe(false);
    expect(matches(5, 5)).toBe(true);
    expect(matches(5, '5')).toBe(false);
    expect(matches('5', 5)).toBe(false);
    expect(matches(true, true)).toBe(true);
    expect(matches(null, undefined)).toBe(false);
  });

  it('compares lists item by item, and objects by the expected keys only', () => {
    expect(matches([1, 'a'], [1, 'A'])).toBe(true);
    expect(matches([1], [1, 2])).toBe(false);
    expect(matches([1], 'x')).toBe(false);
    expect(matches({ a: 1 }, { a: 1, b: 2 })).toBe(true);
    expect(matches({ a: 1 }, { b: 2 })).toBe(false);
    expect(matches({ a: 1 }, [1])).toBe(false);
  });

  it('knows $contains and $oneOf', () => {
    expect(matches({ $contains: ['deploy', 'Finished'] }, 'The deploy finished.')).toBe(true);
    expect(matches({ $contains: ['deploy'] }, 'shipped')).toBe(false);
    expect(matches({ $contains: ['deploy'] }, 3)).toBe(false);
    expect(matches({ $oneOf: ['+1', 'thumbsup'] }, 'THUMBSUP')).toBe(true);
    expect(matches({ $oneOf: [1, 10] }, 2)).toBe(false);
  });

  it('checks matchers', () => {
    expect(matcherProblem({ a: [{ $oneOf: [{ $contains: ['x'] }] }] }, 'm')).toBeUndefined();
    expect(matcherProblem({ $oneOf: [] }, 'm')).toBe('m is not a valid $contains or $oneOf');
    expect(matcherProblem({ $contains: ['x'], $oneOf: ['y'] }, 'm')).toBe('m is not a valid $contains or $oneOf');
    expect(matcherProblem([{ $nope: 1 }], 'm')).toBe('m[0] is not a valid $contains or $oneOf');
  });
});

describe('scoreChoice', () => {
  const listed = ['history', 'post'];
  it.each([
    ['the right call', { tool: 'history', arguments: { channel_id: 'c1', limit: 5 } }, true, 'right tool and arguments'],
    ['no tool', { tool: null, reason: 'none fits' }, false, 'chose no tool'],
    ['a tool the server does not list', { tool: 'search', arguments: {} }, false, 'chose search, which the server does not list'],
    ['the wrong tool', { tool: 'post', arguments: { channel_id: 'C1' } }, false, 'chose post, not history'],
    ['the wrong arguments', { tool: 'history', arguments: { channel_id: 'C1', limit: 10 } }, false, 'right tool, wrong arguments'],
  ] as const)('scores %s', (_name, choice, correct, why) => {
    expect(scoreChoice(TASK, choice, listed)).toMatchObject({ id: 't1', correct, why });
  });

  it("scores a tool the server quietly dropped as a miss, even when the model names it", () => {
    expect(scoreChoice(TASK, { tool: 'history', arguments: { channel_id: 'C1', limit: 5 } }, ['post'])).toMatchObject({ correct: false });
  });

  it('reads tool names from the tool list as sent', () => {
    expect(toolNames([{ name: 'a' }, { title: 'b' }, 'c', null, { name: 3 }])).toEqual(['a']);
  });
});

class ScriptedNewcomer implements NewcomerPort {
  readonly requests: NewcomerRequest[] = [];
  private readonly answer: (request: NewcomerRequest) => NewcomerAnswer;
  constructor(answer: (request: NewcomerRequest) => NewcomerAnswer) {
    this.answer = answer;
  }
  choose(request: NewcomerRequest): Promise<NewcomerAnswer> {
    this.requests.push(request);
    return Promise.resolve(this.answer(request));
  }
}

describe('scoreNewcomer', () => {
  const file = parseTaskFile(taskFile(), 's');
  const tools = [{ name: 'history' }];

  it('asks every task in every trial and counts the right calls by code', async () => {
    const newcomer = new ScriptedNewcomer((request) =>
      request.trial === 2 && request.taskId === 't0'
        ? { valid: false, problems: ['the answer is not JSON'] }
        : { valid: true, choice: { tool: 'history', arguments: { channel_id: 'C1', limit: request.taskId === 't9' ? 4 : 5 } } },
    );
    const score = await scoreNewcomer({ file, tools, label: 'before', trials: 3, newcomer });
    expect(newcomer.requests).toHaveLength(30);
    expect(newcomer.requests[0]).toEqual({ server: 's', tools, taskId: 't0', task: TASK.task, trial: 1 });
    expect(score.trials.map((trial) => trial.correct)).toEqual([9, 8, 9]);
    expect(score.trials[1]?.outcomes[0]).toEqual({ id: 't0', correct: false, why: 'no valid answer: the answer is not JSON' });
    expect(score).toMatchObject({ server: 's', label: 'before', total: 10, median: 9 });
  });

  it('wants at least one trial', async () => {
    await expect(scoreNewcomer({ file, tools, label: 'x', trials: 0, newcomer: new ScriptedNewcomer(() => ({ valid: false, problems: [] })) })).rejects.toThrow('trials');
  });

  it('takes the median trial, the lower middle for an even count', () => {
    expect(median([3, 9, 7])).toBe(7);
    expect(median([4, 8])).toBe(4);
    expect(median([])).toBe(0);
  });

  it('says "7 of 10, then 9 of 10" with the number of trials', () => {
    const score = (value: number, trials: number): NewcomerScore => ({ server: 's', label: 'x', total: 10, median: value, trials: Array.from({ length: trials }, () => ({ correct: value, outcomes: [] })) });
    expect(scoreLine(score(7, 3), score(9, 3))).toBe('7 of 10, then 9 of 10 (median of 3 trials each)');
    expect(scoreLine(score(7, 1), score(9, 1))).toBe('7 of 10, then 9 of 10 (1 trial each)');
    expect(scoreLine(score(7, 1), score(9, 3))).toBe('7 of 10, then 9 of 10 (median of 1 and 3 trials)');
  });
});
