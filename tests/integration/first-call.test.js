/** Every method can be the first call on an instance (issue #245). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import ts from 'typescript';
import { MOVES, STAYS } from '../../src/core/operation-log.js';
import { createJJ } from '../../src/index.js';

let dir;
let ids;

const open = (options) => createJJ({ fs, dir, git, ...options });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-call-'));
  const jj = await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'a', data: 'a' });
  await jj.describe({ message: 'a' });
  const { changeId: a } = (await jj.status()).workingCopy;
  await jj.git.remote.add({ name: 'origin', url: 'http://127.0.0.1:1/r' });
  await jj.bookmark.create({ name: 'm', changeId: a });
  await jj.tag.set({ name: 't', changeId: a });
  const { changeId: b } = await jj.new({ message: 'b' });
  ids = { a, b, operation: (await jj.operations.list({ limit: 2 }))[1].id };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const calls = {
  'operations.abandon': (jj) => jj.operations.abandon({ operation: ids.operation }),
  'git.remote.add': (jj) => jj.git.remote.add({ name: 'two', url: 'http://127.0.0.1:1/x' }),
  'git.remote.remove': (jj) => jj.git.remote.remove({ name: 'origin' }),
  'git.remote.rename': (jj) => jj.git.remote.rename({ oldName: 'origin', newName: 'o' }),
  'git.remote.setUrl': (jj) =>
    jj.git.remote.setUrl({ name: 'origin', url: 'http://127.0.0.1:1/y' }),
  merge: (jj) => jj.merge({ source: ids.b }),
  'file.annotate': (jj) => jj.file.annotate({ path: 'a' }),
  'file.search': (jj) => jj.file.search({ pattern: 'a' }),
  'workspace.updateStale': (jj) => jj.workspace.updateStale(),
  'bookmark.move': (jj) => jj.bookmark.move({ name: 'm', to: ids.b }),
  'bookmark.delete': (jj) => jj.bookmark.delete({ name: 'm' }),
  'bookmark.rename': (jj) => jj.bookmark.rename({ oldName: 'm', newName: 'n' }),
  'bookmark.track': (jj) => jj.bookmark.track({ name: 'm', remote: 'origin' }),
  'bookmark.untrack': (jj) => jj.bookmark.untrack({ name: 'm', remote: 'origin' }),
  'bookmark.forget': (jj) => jj.bookmark.forget({ name: 'm' }),
  'tag.set': (jj) => jj.tag.set({ name: 't2', changeId: ids.a }),
  'tag.delete': (jj) => jj.tag.delete({ name: 't' }),
  'tag.track': (jj) => jj.tag.track({ name: 't', remote: 'origin' }),
  'tag.untrack': (jj) => jj.tag.untrack({ name: 't', remote: 'origin' }),
};

/** @returns {Promise<string>} What it threw as an instance that has read everything */
const errorOf = (promise) =>
  promise.then(
    () => 'none',
    (error) => error.code ?? error.message
  );

it.each(Object.entries(calls))('%s', async (_, call) => {
  const copy = `${dir}-copy`;
  fs.cpSync(dir, copy, { recursive: true });
  const countOf = (one) =>
    fs.readFileSync(path.join(one, '.jj/repo/op_log/oplog.jsonl'), 'utf8').split('\n').length;
  /** What it throws, and how many operations it records. */
  const tryIt = async (jj, one) => {
    const before = countOf(one);
    return [await errorOf(call(jj)), countOf(one) - before];
  };
  try {
    const warm = await open({ dir: copy, autoSnapshot: false });
    await warm.status();
    const expected = await tryIt(warm, copy);
    expect(await tryIt(await open({ autoSnapshot: false }), dir)).toEqual(expected);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true, maxRetries: 5 });
  }
});

it('undo() takes back the first call', async () => {
  await (await open()).bookmark.delete({ name: 'm' });
  expect(await (await open()).bookmark.list()).toEqual([]);
  await (await open()).undo();
  expect((await (await open()).bookmark.list()).map(({ name }) => name)).toEqual(['m']);
});

it('records the working copy that another instance moved', async () => {
  const jj = await open();
  await jj.status();
  const { changeId } = await (await open()).new({ message: 'c' });
  await jj.tag.set({ name: 't2', changeId: ids.a });
  const [last] = await jj.operations.list({ limit: 1 });
  expect(last.view.workingCopy).toBe(changeId);
});

describe('an operation that recorded an old working copy', () => {
  const logFile = () => path.join(dir, '.jj/repo/op_log/oplog.jsonl');
  const linesOf = () => fs.readFileSync(logFile(), 'utf8').trim().split('\n').map(JSON.parse);
  const names = async (jj) => (await jj.log()).map((one) => one.description).sort();
  const at = async (jj) => (await jj.status()).workingCopy.changeId;
  let two;
  let jj;

  /** "two" and "three" with a file each. An instance that knows neither makes a bookmark. */
  const work = async (kind) => {
    const first = await open();
    await first.status();
    jj = await open();
    await jj.write({ path: 'fb', data: 'b' });
    ({ changeId: two } = await jj.new({ message: 'two' }));
    await jj.write({ path: 'f2', data: '2' });
    const { changeId: three } = await jj.new({ message: 'three' });
    await jj.write({ path: 'f3', data: '3' });
    await first[kind].create({ name: 'new', changeId: two });
    return three;
  };
  /** As 2.5.0 did. */
  const damage = (withParent) => {
    const lines = linesOf();
    const old = lines.findLast((line) => line.view.workingCopy === ids.b);
    const wrong = lines.find((line) => /^(bookmark|tag) create new/.test(line.description));
    wrong.view.workingCopy = ids.b;
    if (withParent) wrong.parents = [old.id];
    fs.writeFileSync(logFile(), lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  };
  /** An instance that believes the log, as 2.5.0 did. */
  const openOld = async () => {
    const one = await open();
    one.oplog.load = async function () {
      this.operations = await this.storage.readLines('repo/op_log/oplog.jsonl');
      this.headOperationId = this.operations.at(-1).id;
    };
    return one;
  };

  it.each([
    ['bookmark', false],
    ['bookmark', true],
    ['tag', false],
    ['tag', true],
  ])('%s: undo() and redo() keep @ and the files together (old log: %s)', async (kind, isOld) => {
    const three = await work(kind);
    await jj.new({ message: 'four' });
    if (isOld) damage(false);
    jj = await open();
    await jj.undo(); // back to the bookmark
    expect(await at(jj)).toBe(three);
    // What is recorded next belongs to "three", and nothing gets into "b".
    await jj.write({ path: 'f5', data: '5' });
    await jj.new({ message: 'five' });
    const files = async (changeId) =>
      Object.keys((await jj.show({ changeId })).fileSnapshot)
        .filter((name) => name !== '.gitignore')
        .sort();
    expect(await files(three)).toEqual(['a', 'f2', 'f3', 'f5', 'fb']);
    expect(await files(ids.b)).toEqual(['a', 'fb']);
    expect(await files(two)).toEqual(['a', 'f2', 'fb']);
  });

  it.each([false, true])('redo() of the bookmark brings @ back (old log: %s)', async (isOld) => {
    const three = await work('bookmark');
    if (isOld) damage(false);
    jj = await open();
    await jj.undo();
    expect(await at(jj)).toBe(three);
    await jj.redo();
    expect(await at(jj)).toBe(three);
    expect(await names(jj)).toEqual(expect.arrayContaining(['b', 'three', 'two']));
  });

  it('redo() shows the changes again that an earlier version hid', async () => {
    const three = await work('bookmark');
    const all = await names(jj);
    damage(true);
    await (await openOld()).undo();
    jj = await open();
    expect(await names(jj)).not.toContain('three');
    await jj.redo();
    expect(await names(jj)).toEqual(all);
    expect(await at(jj)).toBe(three);
    expect(fs.existsSync(path.join(dir, 'f3'))).toBe(true);
  });

  it.each([
    'merge side',
    'mark conflict conflict-1 as resolved',
    'abandon operation 0',
    'git fetch from origin',
    'git push to origin',
    'add workspace at /w',
    'remove a.txt',
  ])('does not make right ones wrong that come after it: %s', async (description) => {
    jj = await open();
    const { changeId: c } = await jj.new({ message: 'c' });
    await jj.tag.set({ name: 'stale', changeId: ids.a }); // becomes the one with the old @
    await jj.bookmark.create({ name: 'right', changeId: ids.a });
    await jj.tag.set({ name: 'right', changeId: ids.a });
    await jj.new({ message: 'd' });
    const lines = linesOf();
    const old = lines.find((line) => line.description === 'tag set stale');
    old.description = description;
    old.view.workingCopy = ids.b;
    if (description.startsWith('abandon')) old.metadata = { abandonedOperation: '0' };
    fs.writeFileSync(logFile(), lines.map((line) => `${JSON.stringify(line)}\n`).join(''));

    jj = await open();
    await jj.undo();
    expect(await at(jj)).toBe(c);
    await jj.undo();
    expect(await at(jj)).toBe(c);
    const { changeId } = await jj.new({ message: 'e' });
    expect((await jj.show({ changeId })).parents).toEqual([c]);
  });

  // All operations that the library records. A new one goes into `reads`. The groups decide how an
  // old log is read, so it must not start like one of the other two.
  const OPERATIONS = {
    // Can move the working copy, and always knew where it was.
    moves: [
      ...['abandon change *', 'commit change *', 'edit change *', 'new change *'],
      ...['follow Git HEAD to *', 'git clone from *', 'initialize git-backed repository'],
      ...['initialize repository', 'restore to operation *', 'squash * into *'],
    ],
    // Never move it, and recorded it from memory up to 2.5.0.
    stays: [
      ...['abandon operation *', 'mark conflict * as resolved'],
      ...['add workspace at *', 'forget workspace *', 'remove workspace *'],
      ...['rename workspace * to *', 'update * stale workspace(s)'],
      ...['bookmark advance *', 'bookmark create *', 'bookmark delete *', 'bookmark move *'],
      ...['bookmark forget * from *', 'bookmark rename * to *', 'bookmark set *'],
      ...['bookmark track * from *', 'bookmark untrack *'],
      ...['tag create *', 'tag delete *', 'tag set *', 'tag track * from *', 'tag untrack *'],
      ...['git fetch from *', 'git push to *', 'git remote add * *', 'git remote remove *'],
      ...['git remote rename * *', 'git remote set-url * *'],
    ],
    // Read it first. undo() and redo() are known by their `eventType`.
    reads: [
      ...['absorb into * change(s)', 'auto-snapshot working copy', 'backout *', 'converge *'],
      ...['converge * (unresolved)', 'describe change *', 'duplicate * change(s)'],
      ...['git export (* refs)', 'git import (* refs)', 'merge *', 'metaedit change *'],
      ...['move change * to *', 'move file * to *', 'parallelize * change(s)', 'redo operation'],
      ...['remove *', 'resolve * conflict(s) with *', 'resolve conflict * (*)'],
      ...['restore * path(s) from *', 'restore * path(s) from * into *', 'revert operation *'],
      ...['sign *', 'simplify parents of *', 'snapshot working copy', 'sparse add * pattern(s)'],
      ...['sparse remove * pattern(s)', 'sparse reset (full checkout)', 'sparse set * pattern(s)'],
      ...['split change *', 'unabandon change *', 'undo operation', 'unsign *', 'write *'],
    ],
  };

  /** What src/api/repository.js passes to recordOperation(), with * for what varies. */
  const recorded = () => {
    const file = path.resolve('src/api/repository.js');
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS
    );
    const names = new Set();
    const others = [];
    const isText = (node) => ts.isStringLiteralLike(node) || ts.isTemplateExpression(node);
    const add = (node) => {
      if (isText(node)) {
        const text = node.getText().slice(1, -1);
        names.add(text.replace(/\$\{[^}]*\}/g, '*'));
      }
      // `text` + (more): only the start counts
      else if (ts.isBinaryExpression(node) && isText(node.left)) add(node.left);
      else {
        others.push((ts.isBinaryExpression(node) ? node.left : node).getText());
        if (ts.isBinaryExpression(node)) add(node.right);
      }
    };
    const description = (node) =>
      ts.isObjectLiteralExpression(node) &&
      node.properties.find((one) => one.name?.getText() === 'description');
    const visit = (node) => {
      const text = (one) => one?.getText() ?? '';
      if (ts.isCallExpression(node) && /\brecordOperation$/.test(text(node.expression))) {
        const found = description(node.arguments[0]);
        add(found ? (found.initializer ?? found.name) : node.arguments[0]);
      }
      // Where the texts of `others` are
      if (ts.isCallExpression(node) && text(node.expression) === 'changeSparsePatterns') {
        add(node.arguments[1]);
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        // Another variable of this name is the description of a change.
        const isChange = text(node.initializer).includes('Backout change');
        if (text(node.name) === 'description' && !isChange) add(node.initializer);
        if (text(node.name) === 'operation' && description(node.initializer)) {
          add(description(node.initializer).initializer);
        }
      }
      if (ts.isPropertyAssignment(node) && text(node.name) === '[JOINED]') {
        const found = description(node.initializer);
        if (found?.initializer) add(found.initializer);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return { names: [...names].sort(), others: others.sort() };
  };

  it('knows every operation that the library records', () => {
    const { names, others } = recorded();
    const known = Object.values(OPERATIONS).flat();
    expect(names).toEqual([...known].sort());
    expect(new Set(known).size).toBe(known.length);
    // Not written out where they are recorded. recorded() looks elsewhere for their texts.
    expect(others).toEqual(['description', 'description', 'joined?.description', 'operation']);
    for (const [kind, all] of Object.entries(OPERATIONS)) {
      for (const name of all.map((one) => one.replaceAll('*', '1'))) {
        expect([name, MOVES.test(name), STAYS.test(name)]).toEqual([
          name,
          kind === 'moves',
          kind === 'stays',
        ]);
      }
    }
  });

  it('is not changed when the operation that moved @ was abandoned', async () => {
    const { changeId } = await (await open()).new({ message: 'c' });
    jj = await open();
    const [moved] = await jj.operations.list({ limit: 1 });
    await jj.edit({ changeId: ids.b });
    await jj.edit({ changeId });
    const [again] = await jj.operations.list({ limit: 1 });
    await jj.bookmark.create({ name: 'new', changeId: ids.b });
    await jj.operations.abandon({ operation: again.id });
    const views = (await (await open()).operations.list()).map((one) => one.view.workingCopy);
    expect(views.slice(0, 2)).toEqual([changeId, changeId]);
    expect(moved.view.workingCopy).toBe(changeId);
  });
});
