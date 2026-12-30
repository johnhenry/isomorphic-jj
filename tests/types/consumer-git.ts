// Compiled (never run) by tests/unit/types.test.js: isomorphic-git and its HTTP
// clients are accepted as they are.
import * as fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import webHttp from 'isomorphic-git/http/web';
import { createJJ, type HttpClient } from '../../src/types';

export const clients: HttpClient[] = [http, webHttp];

export async function withGit() {
  const jj = await createJJ({ fs, dir: './my-repo', git, http });
  await jj.git?.init({ userName: 'You', userEmail: 'you@example.com' });
  await jj.git?.fetch({ remote: 'origin' });
  return await jj.log({ limit: 5 });
}
