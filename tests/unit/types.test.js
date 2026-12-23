/**
 * The shipped .d.ts files type-check, with library checks on.
 */

import { describe, test, expect } from '@jest/globals';
import { fileURLToPath } from 'url';
import ts from 'typescript';

describe('shipped types', () => {
  test('compile for a consumer', () => {
    const file = fileURLToPath(new URL('../types/consumer.ts', import.meta.url));
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.NodeJs,
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
      types: [],
    });
    const messages = ts
      .getPreEmitDiagnostics(program)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(messages).toEqual([]);
  }, 60000);
});
