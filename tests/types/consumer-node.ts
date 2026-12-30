// Compiled (never run) by tests/unit/types.test.js: Node's own `fs` is a valid
// `fs` option, in the ways people import it.
import * as fs from 'fs';
import { promises } from 'node:fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import webHttp from 'isomorphic-git/http/web';
import { createJJ, type FileSystem, type HttpClient } from '../../src/types';

export const accepted: FileSystem[] = [fs, { promises }];
export const repositories = accepted.map((each) => createJJ({ fs: each, dir: '/repo' }));
export const direct = createJJ({ fs, dir: '/repo' });
export const clients: HttpClient[] = [http, webHttp];

// The first example of the README, and the one with Git.
export async function first() {
  const jj = await createJJ({ fs, dir: './my-repo', git, http });
  await jj.init({ userName: 'You', userEmail: 'you@example.com' });
  await jj.write({ path: 'README.md', data: '# hello\n' });
  await jj.describe({ message: 'Initial commit' });
  await jj.new({ message: 'Next' });
  await jj.git?.push({ remote: 'origin', refs: ['main'] });
  return await jj.log({ limit: 5 });
}
