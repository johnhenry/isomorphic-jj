// Compiled (never run) by tests/unit/types.test.js: the shipped declarations
// must type-check for a consumer and match the runtime API.
import {
  createJJ,
  jsonDriver,
  packageJsonDriver,
  yamlDriver,
  markdownDriver,
  getBuiltInDrivers,
  JJError,
} from '../../src/types';
import { createBrowserFS, detectCapabilities, serviceWorker } from '../../src/browser/index';

export async function consumer(fs: any) {
  const jj = await createJJ({
    fs,
    dir: '/repo',
    corsProxy: 'https://cors.example',
    author: { name: 'A', email: 'a@example.com' },
    onProgress: (event) => event,
  });

  const changes = await jj.log();
  const id: string = changes[0]!.changeId;
  const count: number = await jj.log({ count: true });

  await jj.metaedit({ changeId: id, author: { name: 'B' } });
  await jj.abandon({ revision: id });
  const made: string = (await jj.new({ message: 'next', parents: [id] })).changeId;
  await jj.simplifyParents({ revision: made });
  await jj.workspace.remove({ id: 'other', force: true });
  const listed: string = jj.template.join(await jj.template.files(id), ', ');
  await jj.bisect.skip();
  await jj.merge({ source: id, dryRun: true, drivers: getBuiltInDrivers() });
  jj.mergeDrivers.register({ '*.json': jsonDriver, 'package.json': packageJsonDriver });
  jj.mergeDrivers.register({ '*.yaml': yamlDriver, '*.md': { driver: markdownDriver } });

  const open = await jj.conflicts.list();
  await jj.amend({ change: open[0]!.conflictId, message: 'x' });
  await jj.squash({ from: '@', into: '@-', message: 'x' });
  await jj.conflicts.resolve({ conflictId: open[0]!.conflictId, strategy: 'ours' });
  await jj.conflicts.resolveAll({ strategy: 'theirs' });
  const markers: string = await jj.conflicts.markers({ conflictId: 'c' });
  await jj.conflicts.markResolved({ conflictId: 'c' });

  await jj.config.load({ override: { user: { name: 'C' } } });
  await jj.tag.track({ name: 'v1', remote: 'origin' });
  await jj.tag.untrack({ name: 'v1' });
  await jj.file.search({ pattern: 'x', nameOnly: true });
  await jj.move({ from: id, to: id, paths: ['a'] });
  jj.addEventListener('change:creating', (event) => event.preventDefault());

  // Internal components stay declared; `gitBackend` is a deprecated alias.
  void [jj.backend, jj.conflictModel, jj.backgroundOps, jj.gitBackend];

  const browserFs = await createBrowserFS({ backend: 'idb', name: 'x' });
  const environment: 'node' | 'browser' = detectCapabilities().environment;
  await serviceWorker.isRegistered();

  return { listed, count, markers, browserFs, environment, error: new JJError('X', 'y').code };
}
