import { Turns } from '../../../src/core/turns.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Notes when each method starts and ends. */
const recorder = () => {
  const seen = [];
  const method =
    (name, ms = 5) =>
    async () => {
      seen.push(`${name}>`);
      await sleep(ms);
      seen.push(`<${name}`);
      return name;
    };
  return { seen, method };
};

it('runs one after the other in the order of the calls, also after an error', async () => {
  const turns = new Turns();
  const { seen, method } = recorder();
  const failing = turns.run(async () => {
    throw new Error('no');
  });
  const all = [turns.run(method('a', 20)), turns.run(method('b')), turns.run(method('c'))];
  await expect(failing).rejects.toThrow('no');
  expect(await Promise.all(all)).toEqual(['a', 'b', 'c']);
  expect(seen).toEqual(['a>', '<a', 'b>', '<b', 'c>', '<c']);
});

it('lets those that read run together, but not past one that changes something', async () => {
  const turns = new Turns();
  const { seen, method } = recorder();
  await Promise.all([
    turns.run(method('r1', 20), true),
    turns.run(method('r2', 40), true),
    turns.run(method('w')),
    turns.run(method('r3'), true),
  ]);
  expect(seen).toEqual(['r1>', 'r2>', '<r1', '<r2', 'w>', '<w', 'r3>', '<r3']);
});

it('runs what the code of the user calls inside of the turn, one after the other', async () => {
  const turns = new Turns(1000);
  const { seen, method } = recorder();
  const outer = turns.run(async () => {
    seen.push('outer>');
    await turns.aside(async () => {
      await turns.run(method('a'));
      await turns.run(() => turns.aside(() => turns.run(method('deep'))));
      turns.run(method('b', 20)); // not awaited: the outer one waits for it
      turns.run(method('c'));
    });
    seen.push('<outer');
  });
  await sleep(0);
  await Promise.all([outer, turns.run(method('later'))]);
  expect(seen[0]).toBe('outer>');
  // One that comes while the code of the user runs cannot be told from the calls of that code.
  const order = seen.filter((name) => !name.includes('later'));
  expect(order).toEqual(['outer>', 'a>', '<a', 'deep>', '<deep', 'b>', '<b', 'c>', '<c', '<outer']);
  expect(turns.levels).toHaveLength(1);
});

it('two at the same time can both wait for code of the user', async () => {
  const turns = new Turns(1000);
  const { method } = recorder();
  const one = (ms) => () =>
    turns.aside(async () => {
      await sleep(ms);
      return await turns.run(method(`${ms}`));
    });
  expect(await Promise.all([turns.run(one(30), true), turns.run(one(10), true)])).toEqual([
    '30',
    '10',
  ]);
  expect(turns.levels).toHaveLength(1);
  expect(await turns.run(method('after'))).toBe('after');
});

it('throws LOCKED when one waits for itself, and goes on after that', async () => {
  const turns = new Turns(50);
  const { method } = recorder();
  await turns.run(async () => {
    await expect(turns.run(method('inside'))).rejects.toMatchObject({ code: 'LOCKED' });
  });
  expect(await turns.run(method('next'))).toBe('next');
});

it('many may wait for longer than the timeout, as long as it goes on', async () => {
  const turns = new Turns(300);
  const { method } = recorder();
  const all = Array.from({ length: 12 }, (_, i) => turns.run(method(`${i}`, 50)));
  expect(await Promise.all(all)).toHaveLength(12);
});

it('waits for one that takes longer than the timeout, as long as it gets something done', async () => {
  const turns = new Turns(300);
  const { method } = recorder();
  const first = turns.run(async () => {
    for (let i = 0; i < 8; i++) {
      await sleep(100);
      turns.goesOn();
    }
  });
  expect(await turns.run(method('second'))).toBe('second');
  await first;
});

it('does not count the time in which the whole process stood still', async () => {
  const turns = new Turns(300);
  const { method } = recorder();
  const first = turns.run(async () => {
    await sleep(50);
    const end = Date.now() + 600;
    while (Date.now() < end);
    await sleep(50);
  });
  expect(await turns.run(method('second'))).toBe('second');
  await first;
});
