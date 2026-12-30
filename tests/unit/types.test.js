/**
 * The shipped .d.ts files type-check, with library checks on.
 */

import { describe, test, expect } from '@jest/globals';
import { fileURLToPath } from 'url';
import ts from 'typescript';
import { createJJ } from '../../src/api/repository.js';
import { MockFS } from '../fixtures/mock-fs.js';

describe('shipped types', () => {
  test.each([
    ['consumer.ts', []],
    ['consumer-node.ts', ['node']],
    // The types of isomorphic-git need a newer TypeScript, which is not ours to check.
    ['consumer-git.ts', ['node'], true],
  ])(
    'compile for a consumer (%s)',
    (name, types, skipLibCheck = false) => {
      const file = fileURLToPath(new URL(`../types/${name}`, import.meta.url));
      const program = ts.createProgram([file], {
        strict: true,
        noEmit: true,
        skipLibCheck,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.NodeJs,
        lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
        types,
      });
      const messages = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(messages).toEqual([]);
    },
    60000
  );

  test('internal components are marked @internal and exist on the instance', async () => {
    const file = fileURLToPath(new URL('../../src/types.d.ts', import.meta.url));
    const source = ts.createSourceFile(
      file,
      ts.sys.readFile(file),
      ts.ScriptTarget.ES2022,
      /* setParentNodes */ true
    );
    const jjInterface = source.statements.find(
      (node) => ts.isInterfaceDeclaration(node) && node.name.text === 'JJ'
    );
    const hasTag = (node, name) => ts.getJSDocTags(node).some((tag) => tag.tagName.text === name);
    const internal = jjInterface.members.filter((member) => hasTag(member, 'internal'));
    const names = (members) => members.map((member) => member.name.text).sort();

    const live = internal.filter((member) => !hasTag(member, 'deprecated'));
    expect(names(live)).toEqual([
      'backend',
      'backgroundOps',
      'bookmarks',
      'conflictModel',
      'graph',
      'oplog',
      'revset',
      'userConfig',
      'workingCopy',
      'workspaces',
    ]);
    expect(names(internal.filter((member) => !live.includes(member)))).toEqual(['gitBackend']);

    const jj = await createJJ({ fs: new MockFS(), dir: '/test/repo', backend: 'mock' });
    expect(names(live).filter((name) => !(name in jj))).toEqual([]);
    expect('gitBackend' in jj).toBe(false);

    // Both ways, also for the namespaces. Names with `_` and these two are internal.
    const notDeclared = ['storage', 'tags', 'addEventListener', 'removeEventListener'];
    notDeclared.push('dispatchEvent');
    const differences = [];
    const compare = (above, holder, members) => {
      const declared = new Set(members.map((member) => member.name?.text));
      for (const name of Object.keys(holder)) {
        if (declared.has(name) || name.startsWith('_') || notDeclared.includes(name)) continue;
        differences.push(`${above}${name} is not in the types`);
      }
      for (const member of members) {
        const name = member.name.text;
        if (hasTag(member, 'internal')) continue;
        if (!(name in holder)) differences.push(`${above}${name} is only in the types`);
        else if (member.type && ts.isTypeLiteralNode(member.type)) {
          compare(`${name}.`, holder[name], [...member.type.members]);
        }
      }
    };
    compare('', jj, [...jjInterface.members]);
    expect(differences).toEqual([]);
  });
});
