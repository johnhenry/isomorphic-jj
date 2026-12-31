/** One edit gives one automatic snapshot, which does not start the next one (issue #191). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

it('makes no operations by itself after an edit', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-watch-')));
  const jj = await createJJ({ fs, dir });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  const count = async () => (await jj.operations.list()).length;
  await jj.background.start();
  await jj.background.enableAutoSnapshot({ debounceMs: 100 });
  try {
    await sleep(500);
    const before = await count();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    for (let i = 0; i < 100 && (await count()) === before; i++) await sleep(100);
    await sleep(1000);
    const after = await count();
    expect(after).toBeGreaterThan(before);
    await sleep(2000);
    expect(await count()).toBe(after);
  } finally {
    await jj.background.stop();
    await sleep(300);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
