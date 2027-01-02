/**
 * Runs every JavaScript example in README.md, so that an example that stops
 * working (or never worked) fails here.
 *
 * A block runs in a small repository made by `sandbox()`. IDs that only stand
 * for "some change" (`'abc123'`) are replaced with real ones. A new README
 * block needs an entry in `cases`; the first test says which one is missing.
 */

import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import realGit from 'isomorphic-git';
import * as api from '../../src/index.js';
import * as browser from '../../src/browser/index.js';

const readme = fs.readFileSync(fileURLToPath(new URL('../../README.md', import.meta.url)), 'utf8');

/** `{ 'Heading': [code, ...] }` for the javascript blocks, in reading order. */
function javascriptBlocks(markdown) {
  const blocks = {};
  let heading = '';
  let code = null;
  for (const line of markdown.split(/\r?\n/)) {
    if (code) {
      if (line === '```') {
        (blocks[heading] ??= []).push(code.join('\n'));
        code = null;
      } else {
        code.push(line);
      }
    } else if (line === '```javascript') {
      code = [];
    } else {
      heading = /^#{2,4} (.*)/.exec(line)?.[1] ?? heading;
    }
  }
  return blocks;
}

const blocks = javascriptBlocks(readme);
const AsyncFunction = (async () => {}).constructor;

let tmp;
let remoteCalls;

beforeEach(async () => {
  tmp = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jj-readme-')));
  remoteCalls = [];
});

afterEach(async () => {
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

/** Run one block. Returns the last repository the block created, or `scope.jj`. */
async function run(code, scope = {}) {
  let jj = scope.jj;
  const createJJ = async (options) => {
    const dir = path.join(tmp, 'readme', options.dir);
    await fs.promises.mkdir(dir, { recursive: true });
    jj = await api.createJJ({ ...options, dir });
    return jj;
  };
  const modules = {
    '@johnhenry/isomorphic-jj': { ...api, createJJ },
    // Node has no IndexedDB: the browser examples run on the file system.
    '@johnhenry/isomorphic-jj/browser': { ...browser, createBrowserFS: async () => fs },
    'isomorphic-git': { default: realGit },
    'isomorphic-git/http/node': { default: {} },
    'isomorphic-git/http/web': { default: {} },
    fs: { default: fs },
  };
  const body = code.replace(
    /^import (?:(\w+)|(\{[^}]*\})) from '([^']+)';/gm,
    (_, name, names, from) => {
      if (!modules[from]) throw new Error(`README imports ${from}, which this test does not know`);
      return `const ${names ?? `{ default: ${name} }`} = __modules[${JSON.stringify(from)}];`;
    }
  );
  const names = { console: { log() {} }, ...scope, __modules: modules };
  // The inner braces let an example declare its own `jj` or `fs`.
  await new AsyncFunction(...Object.keys(names), `{\n${body}\n}`)(...Object.values(names));
  return jj;
}

/**
 * A repository with `main` (base -> working copy) and a `feature` change beside
 * it; both changed `file.txt`, `config.json` and `package.json`.
 */
async function sandbox() {
  const dir = path.join(tmp, 'sandbox');
  await fs.promises.mkdir(dir);
  const jj = await api.createJJ({ fs, dir, git: realGit });
  await jj.git.init({ userName: 'You', userEmail: 'you@example.com' });
  // The examples talk to an `origin` that does not exist here: only note the calls.
  jj.git.fetch = async (args) => void remoteCalls.push(['fetch', args]);
  jj.git.push = async (args) => void remoteCalls.push(['push', args]);
  const at = async () => (await jj.status()).workingCopy.changeId;
  const files = async (side) => {
    await jj.write({ path: 'file.txt', data: `${side}\n` });
    await jj.write({ path: 'config.json', data: JSON.stringify({ base: 1, [side]: 1 }) });
    await jj.write({ path: 'package.json', data: JSON.stringify({ version: side }) });
  };

  await files('base');
  await jj.write({ path: 'old.txt', data: 'old\n' });
  await jj.write({ path: 'unwanted.txt', data: 'x\n' });
  await jj.write({ path: 'docs/a.md', data: '# A\n' });
  await jj.write({ path: 'app.js', data: 'app\n' });
  await jj.describe({ message: 'base' });
  const baseId = await at();

  await jj.new({ message: 'feature' });
  await files('feature');
  await jj.describe({ message: 'feature' });
  const featureId = await at();
  for (const name of ['feature', 'feature-branch']) {
    await jj.bookmark.set({ name, changeId: featureId });
  }

  await jj.new({ message: 'main', parents: [baseId] });
  await files('main');
  await jj.describe({ message: 'main' });
  const mainId = await at();
  await jj.bookmark.set({ name: 'main', changeId: mainId });

  const read = (file) => fs.promises.readFile(path.join(dir, file), 'utf8');
  return { jj, dir, fs, read, baseId, featureId, mainId };
}

const withIds = (code, ids) =>
  Object.entries(ids).reduce((text, [from, to]) => text.replaceAll(from, to), code);

const passes = async (code) => void (await run(code, await sandbox()));

const cases = {
  '': [
    async (code) => {
      const jj = await run(code);
      expect(await jj.log()).toHaveLength(1);
    },
  ],
  'Node.js': [
    async (code) => {
      const jj = await run(code);
      expect((await jj.log()).map((c) => c.description)).toEqual(['Initial commit']);
    },
  ],
  Browser: [async (code) => expect(await run(code)).toHaveProperty('describe')],
  'Basic Workflow': [
    async (code) => {
      const jj = await run(code);
      expect((await jj.log()).map((c) => c.description)).toEqual(['Add feature', 'Initial commit']);
    },
  ],
  'Browser Usage': [async (code) => expect(await (await run(code)).log()).toHaveLength(1)],
  'Mental Model Shift': [
    async (code) => {
      const env = await sandbox();
      await run(withIds(code, { abc123: env.featureId }), env);
    },
  ],
  'Understanding Working Copy vs Parent': [passes, passes],
  'File Operations': [
    async (code) => {
      // The two halves show the same calls twice, so each gets its own files.
      const [first, second] = code.split('// 100% Backward compatible');
      const env = await sandbox();
      await run(withIds(first, { abc123: env.baseId }), env);
      expect(await env.jj.listFiles()).not.toContain('unwanted.txt');
      await env.jj.write({ path: 'old.txt', data: 'old\n' });
      await run(`//${second}`, env);
      expect(await env.jj.listFiles()).not.toContain('file.txt');
      expect(await env.read('new.txt')).toBe('old\n');
    },
  ],
  'Change Management': [
    async (code) => {
      const env = await sandbox();
      await run(withIds(code, { abc123: env.featureId }), env);
    },
  ],
  'History Editing': [
    async (code) => {
      // Each call reshapes history, so each runs in a repository of its own.
      const calls = code.split(/\n(?=await jj\.)/).slice(1);
      expect(calls).toHaveLength(9);
      for (const call of calls) {
        await fs.promises.rm(path.join(tmp, 'sandbox'), { recursive: true, force: true });
        const env = await sandbox();
        if (call.includes('unabandon(')) await env.jj.abandon({ changeId: env.featureId });
        await run(withIds(call, { abc123: env.baseId, def456: env.mainId }), {
          ...env,
          change2: env.baseId,
          experimental: env.featureId,
          feature: env.featureId,
          updatedMain: env.mainId,
        });
      }
    },
  ],
  'Revsets - Powerful Queries': [
    async (code) => {
      const env = await sandbox();
      const { jj, baseId, featureId, mainId } = env;
      const ids = { abc123: baseId, rev1: featureId, rev2: mainId, 'base..tip': `${baseId}..@` };
      await run(withIds(code, ids), env);
      const log = async (revset) => (await jj.log({ revset })).map((c) => c.changeId);
      expect(await log('root()')).toEqual([baseId]);
      expect(await log('last(7d) & file(*.js)')).toContain(baseId);
      expect(await jj.revset.evaluate(`connected(${baseId}, ${mainId})`)).toEqual([true]);
      expect(await jj.revset.evaluate(`connected(${featureId}, ${mainId})`)).toEqual([false]);
    },
  ],
  'Complete Undo/Redo': [
    async (code) => {
      const env = await sandbox();
      const undone = [];
      const { undo } = env.jj;
      env.jj.undo = async () => undone.push((await undo()).undoneOperation.description);
      await run(code, env);
      expect(undone).toHaveLength(2);
      expect(undone[0]).not.toBe(undone[1]);
    },
  ],
  FAQ: [
    async (example) => {
      const code = `import { createJJ } from '@johnhenry/isomorphic-jj';\n${example}`;
      const scope = { fs, dir: 'often', git: realGit, http: {} };
      const first = await run(code, scope);
      await first.describe({ message: 'kept' });
      const again = await run(code, scope);
      expect((await again.log()).map((c) => c.description)).toEqual(['kept']);
    },
  ],
  'Git Interoperability': [
    async (code) => {
      // It begins with git.init(), so there is only a Git repository.
      const env = await sandbox();
      await fs.promises.rm(path.join(env.dir, '.jj'), { recursive: true });
      await run(code, env);
      expect(remoteCalls.map(([name]) => name)).toEqual(['fetch', 'push']);
    },
  ],
  'First-Class Conflicts': [
    async (code) => {
      const env = await sandbox();
      const { conflicts, right, left } = await env.jj.merge({
        source: 'feature-branch',
        dryRun: true,
      });
      expect(conflicts.map((c) => c.path)).toContain('file.txt');
      expect([left, right]).toEqual([env.mainId, env.featureId]);
      await run(code.replace(/\n\/\/ Undo restores[^]*$/, ''), env);
      expect(await env.jj.conflicts.list()).toEqual([]);
      expect(await env.read('file.txt')).toBe('main\n');
      await env.jj.undo();
      expect(await env.jj.conflicts.list()).toHaveLength(1);
    },
  ],
  'Custom Merge Drivers (v0.5)': [
    async (code) => {
      const env = await sandbox();
      await run(code, env);
      const open = (await env.jj.conflicts.list()).map((c) => c.path);
      expect(open).toContain('file.txt');
      expect(open).toContain('config.json'); // customDriver leaves it as a conflict
    },
  ],
  'Conflict Resolution Enhancements (v0.5)': [
    async (code) => {
      // The preview and the merge, then each way to resolve on a fresh merge.
      const [setup, ...ways] = code.split(/\n(?=await jj\.conflicts\.|const markers)/);
      expect(ways).toHaveLength(9);
      for (const way of ways) {
        await fs.promises.rm(path.join(tmp, 'sandbox'), { recursive: true, force: true });
        const env = await sandbox();
        await env.jj.write({ path: 'src/config/a.txt', data: 'x\n' });
        env.jj.mergeDrivers.register({
          'package.json': () => ({ content: '{}', hasConflict: false }),
        });
        await run(setup, env);
        const open = await env.jj.conflicts.list();
        const conflict = open.find((c) => c.path === 'file.txt');
        await run(way, { ...env, conflict });
        const left = await env.jj.conflicts.list();
        if (/^const markers|path: 'src\/config/.test(way)) expect(left).toHaveLength(open.length);
        else expect(left.length).toBeLessThan(open.length);
      }
    },
  ],
  'Bookmarks (Not Branches)': [
    async (code) => {
      const { jj } = await sandbox();
      await run(code, { jj });
      expect((await jj.bookmark.list()).map((b) => b.name)).toContain('feature-x');
      expect(remoteCalls).toHaveLength(1);
    },
  ],
  'Browser Support': [passes],
  'Multiple Working Copies (Workspaces)': [
    async (code) => {
      const env = await sandbox();
      const at = path.join(tmp, 'workspace');
      const placed = code.replace("'./feature-branch'", JSON.stringify(at));
      await run(placed, { ...env, someChangeId: env.featureId });
      expect(await env.jj.workspace.list()).toHaveLength(1);
    },
  ],
  'Background Operations (Node.js)': [
    async (code) => {
      const env = await sandbox();
      try {
        await run(code, env);
      } finally {
        await env.jj.background.stop();
      }
      expect(remoteCalls).toHaveLength(1);
    },
  ],
  'Event System': [passes],
  'Shallow Clones': [
    async (code) => {
      await run(code, await sandbox());
      expect(remoteCalls[0][1]).toMatchObject({ depth: 1, singleBranch: true });
    },
  ],
  'Stacked Changes (Like Stacked PRs)': [passes],
  'Experimentation Without Fear': [passes],
  'Code Review Workflow': [
    async (code) => {
      const { jj } = await sandbox();
      await run(code, { jj });
      expect((await jj.bookmark.list()).map((b) => b.name)).toContain('review/feature-x');
      expect(remoteCalls).toHaveLength(1);
    },
  ],
};

describe('merge() takes names', () => {
  test('a revset or a bookmark name, and @ as dest', async () => {
    const { jj, featureId, mainId } = await sandbox();
    for (const source of ['feature', 'feature-branch', featureId, 'description(feature)']) {
      const preview = await jj.merge({ source, dest: '@', dryRun: true });
      expect([preview.left, preview.right]).toEqual([mainId, featureId]);
    }
    await jj.merge({ source: 'feature', dest: 'main', dryRun: true });
  });

  test('refuses an unknown name, several changes, and a dest that is not the working copy', async () => {
    const { jj, read } = await sandbox();
    await expect(jj.merge({ source: 'nope' })).rejects.toMatchObject({ code: 'INVALID_REVSET' });
    await expect(jj.merge({ source: 'all()' })).rejects.toThrow(/has to be one change, got 3/);
    await jj.new({ message: 'on top of main' });
    const before = await read('file.txt');
    await expect(jj.merge({ source: 'feature', dest: 'main' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(await read('file.txt')).toBe(before);
  });
});

describe('README examples', () => {
  test('every javascript block has a case', () => {
    const count = (map) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v.length]));
    expect(count(cases)).toEqual(count(blocks));
  });

  // Some make nine repositories, with more than 200 calls in total. That takes 12 to 29 s on a
  // Windows runner, and twice it took more than the usual 30 s.
  const LIMIT = 120000;
  for (const [heading, list] of Object.entries(cases)) {
    list.forEach((check, index) => {
      test(`${heading} (${index + 1})`, () => check(blocks[heading][index]), LIMIT);
    });
  }
});
