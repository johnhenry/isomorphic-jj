// Compiled (never run) by tests/unit/types.test.js: Node's own `fs` is a valid
// `fs` option, in the ways people import it.
import * as fs from 'fs';
import { promises } from 'node:fs';
import { createJJ, type FileSystem } from '../../src/types';

export const accepted: FileSystem[] = [fs, { promises }];
export const repositories = accepted.map((each) => createJJ({ fs: each, dir: '/repo' }));
export const direct = createJJ({ fs, dir: '/repo' });
