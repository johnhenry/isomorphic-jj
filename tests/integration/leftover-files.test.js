/** Temporary files of a killed process go, but not those that may be in use (issue #89). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const PLACES = ['', 'repo', 'repo/store', 'repo/store/files', 'repo/store/files/ab', 'repo/op_log'];
let dir;
const at = (name) => path.join(dir, name);
const put = (name, hours) => {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), 'left over');
  const time = new Date(Date.now() - hours * 3600 * 1000);
  fs.utimesSync(at(name), time, time);
};
const open = async () => {
  const jj = await createJJ({ fs, dir });
  await jj.log();
  return jj;
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-left-'));
  const jj = await createJJ({ fs, dir });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'big', data: 'x'.repeat(200000) });
  await jj.describe({ message: 'one' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it.each(PLACES)('in .jj/%s', async (place) => {
  const old = `.jj/${place}/graph.json.tmp.1700000000000.0a1b-2c3d`;
  const other = `.jj/${place}/checkout.tmp.k3j9x`;
  const recent = `.jj/${place}/graph.json.tmp.1700000000001.0a1b-2c3d`;
  const future = `.jj/${place}/checkout.tmp.k3j9y`;
  put(old, 25);
  put(other, 25);
  put(recent, 23);
  put(future, -48);
  await open();
  expect([old, other, recent, future].map((name) => fs.existsSync(at(name)))).toEqual([
    ...[false, false],
    ...[true, true],
  ]);
});

it('leaves everything else alone, however old it is', async () => {
  put('a.tmp.1', 1000);
  put('.jj/repo/store/mine.txt', 1000);
  const time = new Date(0);
  const all = () =>
    fs
      .readdirSync(dir, { recursive: true })
      .filter((name) => !fs.statSync(at(name)).isDirectory())
      .sort();
  const before = all();
  for (const name of before) fs.utimesSync(at(name), time, time);
  const jj = await open();
  expect(all()).toEqual(before);
  expect(await jj.read({ path: 'big' })).toHaveLength(200000);
});

it('a repository that cannot be written still opens', async () => {
  put('.jj/repo/checkout.tmp.k3j9x', 25);
  const refuse = async () => {
    throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
  };
  const readOnly = {
    ...fs,
    promises: { ...fs.promises, unlink: refuse, writeFile: refuse, rename: refuse, mkdir: refuse },
  };
  const jj = await createJJ({ fs: readOnly, dir });
  expect(await jj.log()).toHaveLength(1);
});
