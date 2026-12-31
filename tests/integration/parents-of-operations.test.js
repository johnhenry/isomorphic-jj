/** One undo() takes back one operation, also after another process added some (issue #238). */

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { createJJ } from '../../src/index.js';

const INDEX = pathToFileURL(path.resolve('src/index.js')).href;
let dir;
let jj;
const open = () => createJJ({ fs, dir });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-parents-'));
  jj = await open();
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const logFile = () => path.join(dir, '.jj/repo/op_log/oplog.jsonl');
const linesOf = () => fs.readFileSync(logFile(), 'utf8').trim().split('\n').map(JSON.parse);
/** What is on disk, not what an instance has in memory. */
const expectChain = () => {
  const lines = linesOf();
  lines.forEach(({ parents }, i) => expect(parents).toEqual(i > 0 ? [lines[i - 1].id] : []));
};
const messages = async (from) =>
  (await from.log())
    .map((change) => change.description)
    .filter((text) => text !== '(root)')
    .sort();

/** undo() until only the root is left, then redo() until everything is back. */
const undoAll = async (instances) => {
  const all = await messages(instances[0]);
  for (let left = all.length - 1; left >= 0; left--) {
    await instances[left % instances.length].undo();
    expect(await messages(instances[0])).toHaveLength(left);
  }
  for (let count = 1; count <= all.length; count++) {
    await instances[count % instances.length].redo();
    expect(await messages(instances[0])).toHaveLength(count);
  }
  expect(await messages(instances[0])).toEqual(all);
};

it('two instances that work in turns', async () => {
  const both = [jj, await open()];
  const seen = [];
  for (let i = 0; i < 8; i++) {
    await both[[0, 1, 1, 0, 0, 0, 1, 0][i]].new({ message: `${i}` });
    seen.push([linesOf().at(-1).id, await messages(jj)]);
  }
  expectChain();
  for (const [operation, then] of seen) {
    for (const one of both) {
      expect(await messages(await one.operations.at({ operation }))).toEqual(then);
    }
  }
  await undoAll(both);
  expectChain();
}, 60000);

it('two processes at the same moment', async () => {
  const run = (name) => {
    const script = `
      import fs from 'fs';
      import { createJJ } from ${JSON.stringify(INDEX)};
      const jj = await createJJ({ fs, dir: process.argv[1] });
      for (let i = 0; i < 6; i++) {
        await jj.new({ message: '${name}' + i });
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 100));
      }`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir]);
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (output += d));
    return new Promise((resolve) => child.on('close', (code) => resolve({ code, output })));
  };
  const results = await Promise.all([run('a'), run('b'), jj.new({ message: 'here' })]);
  expect(results.slice(0, 2)).toEqual(Array(2).fill({ code: 0, output: '' }));
  expect(await messages(jj)).toHaveLength(13);
  expectChain();
  await undoAll([jj, await open()]);
}, 120000);

it('a log that has wrong parents already', async () => {
  for (const message of ['a', 'b', 'c', 'd']) await jj.new({ message });
  const lines = linesOf();
  for (const line of lines.slice(2)) line.parents = [lines[0].id];
  fs.writeFileSync(logFile(), lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  await undoAll([await open()]);
});
