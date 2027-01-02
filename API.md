# isomorphic-jj API Reference

Complete API reference for isomorphic-jj, a pure JavaScript implementation of Jujutsu VCS. This document describes all available methods and their corresponding JJ CLI commands.

---

## Table of Contents

- [Getting Started](#getting-started)
- [Core Repository Operations](#core-repository-operations)
- [Change Operations](#change-operations)
- [File Operations](#file-operations)
- [Bookmark Operations](#bookmark-operations)
- [Workspace Operations](#workspace-operations)
- [Git Operations](#git-operations)
- [Conflict Management](#conflict-management)
- [Operation Log](#operation-log)
- [Statistics and Analytics](#statistics-and-analytics)
- [Revset Query Language](#revset-query-language)

---

## Getting Started

```javascript
import { createJJ } from '@johnhenry/isomorphic-jj';

// Node.js
import fs from 'fs';
const jj = await createJJ({ fs, dir: '/path/to/repo' });

// Browser
import { createBrowserFS } from '@johnhenry/isomorphic-jj/browser';
const fs = await createBrowserFS({ name: 'my-repos' });
const jj = await createJJ({ fs, dir: '/repo' });
```

---

## Initialization

### `createJJ(options)`
Create a new JJ repository instance. This is the primary entry point for all isomorphic-jj operations.

**Parameters**:
```typescript
{
  fs: FileSystem;           // File system implementation (Node.js fs or LightningFS)
  dir: string;              // Working directory path (absolute)
  git?: GitModule;          // Optional: isomorphic-git module for enhanced Git operations
  http?: HttpClient;        // Optional: HTTP client for remote operations (isomorphic-git/http)
  corsProxy?: string;       // Optional: CORS proxy URL for browser environments
  author?: {                // Optional: Default author, used when the repo has no configured user
    name: string;
    email: string;
  };
  onProgress?: (event) => void;  // Optional: Progress callback for git clone/fetch/push
  autoSnapshot?: boolean;   // Optional: Look for changed files on disk before each command (default: true)
  followHead?: boolean;     // Optional: Go on from commits made with Git (default: false, see git.import())
  gitHistory?: boolean;     // Optional: log() and revsets have all commits in Git (default: false, see git.import())
  lockTimeout?: number;     // Optional: How long to wait for another process, in ms, before `LOCKED` (default: 60000)
}
```

**Returns**: `Promise<JJ>`

The parts of the library on the instance, such as `jj.graph` and `jj.workingCopy`, are internal. Their
methods do not wait for the methods that are at work: `jj.graph.load()` in the middle of one can lose a
change. Use `log()`, `show()` and `status()`.

The JJ instance provides access to all repository operations through organized namespaces:
- Core operations: `init()`, `status()`, `log()`, `show()`, `diff()`, `describe()`, `commit()`, etc.
- `bookmark.*` - Bookmark management
- `file.*` - File operations
- `git.*` - Git backend operations
- `workspace.*` - Multiple working copy management
- `operations.*` - Operation log and undo/redo
- `conflicts.*` - Conflict resolution
- `config.*` - Configuration management
- `remote.*` - Convenience aliases for git operations

**Example (Node.js)**:
```javascript
import { createJJ } from '@johnhenry/isomorphic-jj';
import fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node/index.js';

const jj = await createJJ({
  fs,
  dir: '/Users/alice/projects/my-repo',
  git,
  http,
  author: {
    name: 'Alice Developer',
    email: 'alice@example.com'
  }
});

// Initialize repository
await jj.init({
  userName: 'Alice Developer',
  userEmail: 'alice@example.com'
});

// Start working
await jj.write({ path: 'README.md', data: '# My Project' });
await jj.describe({ message: 'Initial commit' });
```

**Example (Browser with LightningFS)**:
```javascript
import { createJJ } from '@johnhenry/isomorphic-jj';
import FS from '@isomorphic-git/lightning-fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/web/index.js';

// Create LightningFS instance (IndexedDB backend)
const fs = new FS('my-app-repos');

const jj = await createJJ({
  fs,
  dir: '/my-repo',
  git,
  http,
  corsProxy: 'https://cors.isomorphic-git.org',
  author: {
    name: 'Alice Developer',
    email: 'alice@example.com'
  },
  onProgress: (event) => {
    console.log(`${event.phase}: ${event.loaded}/${event.total}`);
  }
});

// Initialize repository
await jj.init({
  userName: 'Alice Developer',
  userEmail: 'alice@example.com'
});
```

**Example (Browser with OPFS - Origin Private File System)**:
```javascript
import { createJJ } from '@johnhenry/isomorphic-jj';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/web/index.js';

// Use OPFS for better performance in supported browsers
const root = await navigator.storage.getDirectory();
const repoDir = await root.getDirectoryHandle('my-repo', { create: true });

// OPFS adapter for isomorphic-git
const fs = {
  promises: {
    readFile: async (path) => {
      const handle = await getFileHandle(repoDir, path);
      const file = await handle.getFile();
      return new Uint8Array(await file.arrayBuffer());
    },
    writeFile: async (path, data) => {
      const handle = await getFileHandle(repoDir, path, { create: true });
      const writable = await handle.createWritable();
      await writable.write(data);
      await writable.close();
    },
    // ... other fs methods
  }
};

const jj = await createJJ({
  fs,
  dir: '/my-repo',
  git,
  http
});
```

**Notes**:
- The `fs` parameter must implement Node.js fs.promises API
- For browsers, use `@isomorphic-git/lightning-fs` or OPFS
- The `git` and `http` parameters are required for Git operations (clone, fetch, push)
- A clone, fetch or push in Node.js fails when there is no connection after 30 seconds, or when the server
  sends nothing for five minutes. For another limit of silence, in milliseconds, or none with 0, pass
  `http` as `{ request: (args) => http.request({ ...args, fetchOptions: { timeout: 60000 } }) }`. One
  below 30 seconds holds for the connection too. A larger one, or 0, does not lift the 30 seconds, and
  they do not cover what a proxy does before it hands out the connection (`CONNECT`). To stop a call, give `http.request()` a `signal` of an
  `AbortController` in the same way
- The `dir` path should be absolute
- Multiple `createJJ` instances can work with different directories
- The returned JJ instance is stateful and maintains repository state

---

## Exported Functions and Utilities

### Browser Utilities

isomorphic-jj provides additional browser-specific utilities, all exported from
the `@johnhenry/isomorphic-jj/browser` entry point (see `src/browser/helpers.js`):

#### `createBrowserFS(opts?)`
Create an isomorphic-git-compatible filesystem for the browser. By default,
dynamically `import()`s `@isomorphic-git/lightning-fs` (an optional
dependency you install yourself) and constructs an IndexedDB-backed
instance. **Asynchronous** — always `await` the result.

**Options**:
```typescript
{
  backend?: 'idb' | 'memory'; // storage backend (default 'idb')
  name?: string;              // IndexedDB database name (default 'jj')
  wipe?: boolean;             // wipe existing data (default false)
  fs?: any;                   // bring your own fs — see below
}
```

**Returns**: `Promise<Object>` — a filesystem instance compatible with
isomorphic-git (has a `.promises` API).

**Example**:
```javascript
import { createBrowserFS } from '@johnhenry/isomorphic-jj/browser';

const fs = await createBrowserFS({ name: 'my-repo' });
```

**Bring your own filesystem**: pass `opts.fs` to skip the LightningFS
auto-import entirely — useful for `memfs`, a custom OPFS-backed fs, or a
LightningFS instance you already constructed. If `opts.fs` is a function it
is treated as a LightningFS-shaped constructor and instantiated as
`new opts.fs(name, { wipe })`; otherwise it is assumed to already be a
ready-to-use fs instance and is returned unchanged.

```javascript
import { fs as memfs } from 'memfs';

const fs = await createBrowserFS({ fs: memfs });
```

---

#### `detectCapabilities()`
Detect browser capabilities for storage and worker support. Synchronous —
returns `{ environment: 'node', ... }` outside a browser instead of throwing.

**Returns**:
```typescript
{
  environment: 'browser' | 'node';
  indexedDB: boolean;          // IndexedDB support
  serviceWorker: boolean;      // Service Worker support
  persistentStorage: boolean;  // Persistent storage API present
  sharedArrayBuffer: boolean;  // SharedArrayBuffer support
  webWorker: boolean;          // Web Worker support
}
```

**Example**:
```javascript
import { detectCapabilities } from '@johnhenry/isomorphic-jj/browser';

const caps = detectCapabilities();
if (caps.indexedDB && caps.serviceWorker) {
  console.log('Offline support available');
}
```

---

#### `requestPersistentStorage()`
Request persistent storage permission from the browser (prevents eviction
under storage pressure).

**Returns**: `Promise<boolean>` - `true` if permission granted

**Example**:
```javascript
import { requestPersistentStorage } from '@johnhenry/isomorphic-jj/browser';

const granted = await requestPersistentStorage();
console.log(granted ? 'Storage will persist across sessions' : 'Storage may be evicted');
```

---

#### `isPersistentStorage()`
Check whether persistent storage has already been granted, without prompting.

**Returns**: `Promise<boolean>`

**Example**:
```javascript
import { isPersistentStorage } from '@johnhenry/isomorphic-jj/browser';

if (!(await isPersistentStorage())) {
  console.log('Storage is not yet persistent');
}
```

---

#### `getStorageQuota()`
Get current storage usage and quota via `navigator.storage.estimate()`.
Returns `null` where the Storage API isn't supported.

**Returns**:
```typescript
Promise<{
  usage: number;       // Current usage in bytes
  quota: number;       // Total quota in bytes
  available: number;   // quota - usage
  percentage: number;  // Usage percentage
} | null>
```

**Example**:
```javascript
import { getStorageQuota } from '@johnhenry/isomorphic-jj/browser';

const quota = await getStorageQuota();
if (quota) {
  console.log(`Using ${quota.usage} of ${quota.quota} bytes (${quota.percentage}%)`);
}
```

---

#### `serviceWorker`
Namespace with `register(scriptURL, options?)`, `unregister()`, and
`isRegistered()` helpers for offline support. See `src/browser/helpers.js`
for the full signatures.

There is no built-in "clear all storage" helper — the library doesn't own
a separate storage namespace to wipe. To reset a repo, delete its
`createBrowserFS({ name })` database directly (e.g. `indexedDB.deleteDatabase(name)`)
or point `createBrowserFS({ wipe: true })` at it.

---

### Error Handling

#### `JJError`
All errors thrown by isomorphic-jj are instances of `JJError`.

**Properties**:
```typescript
class JJError extends Error {
  code: string;          // Error code (e.g., 'INVALID_ARGUMENT')
  context?: any;         // Additional context about the error
  suggestion?: string;   // Helpful suggestion for fixing
  details?: any;         // Detailed error information
}
```

**Common Error Codes**:
- `INVALID_ARGUMENT` - Missing or invalid parameter, or a name that a method does not know where it would act on the working copy: `abandon({ id })`
- `CHANGE_NOT_FOUND`, `FILE_NOT_FOUND`, `WORKSPACE_NOT_FOUND` - There is no such one
- `NOT_FOUND` - Bookmark or Git remote not found
- `BOOKMARK_EXISTS`, `REMOTE_EXISTS`, `ALREADY_INITIALIZED` - It exists already
- `INVALID_REVSET` - Not a valid revset
- `GIT_HEAD_MOVED` - A commit was made with Git, see `git.import()`
- `STORAGE_READ_FAILED` - Failed to read from storage
- `STORAGE_WRITE_FAILED` - Failed to write to storage
- `LOCKED` - Another process or instance was at work on the repository for longer than `lockTimeout`, or another method of this one got nothing done for that time
- `UNSUPPORTED_OPERATION` - Operation not supported in current environment
- `OPERATION_NOT_FOUND` - Operation not found in log
- `CANNOT_ABANDON` - Cannot abandon (e.g., last operation)

**Example**:
```javascript
import { createJJ, JJError } from '@johnhenry/isomorphic-jj';

try {
  await jj.bookmark.create({ name: 'main' });
} catch (error) {
  if (error instanceof JJError) {
    console.error(`Error [${error.code}]: ${error.message}`);
    if (error.suggestion) {
      console.log(`Suggestion: ${error.suggestion}`);
    }
    if (error.context) {
      console.log('Context:', error.context);
    }
  } else {
    throw error;
  }
}
```

---

### Type Definitions

isomorphic-jj exports TypeScript type definitions for all APIs:

```typescript
import type {
  JJ,
  Change,
  ChangeID,
  CommitID,
  Bookmark,
  Conflict,
  Operation,
  OperationID,
  Workspace,
  Status,
  RepositoryStats,
  Revset,
  ConflictType,
  JJError
} from '@johnhenry/isomorphic-jj';
```

See the full type definitions in `src/types.d.ts`.

---

## Core Repository Operations

### `jj.init(options)`
Initialize a new JJ repository.

**CLI equivalent**: `jj init`

**Parameters**:
```typescript
{
  userName: string;      // User name for commits
  userEmail: string;     // User email for commits
}
```

**Returns**: `Promise<void>`

Throws `ALREADY_INITIALIZED` when there is a repository. With a `git` option it does the same as [`jj.git.init()`](#jjgitinitoptions).

**Example**:
```javascript
await jj.init({
  userName: 'Alice Developer',
  userEmail: 'alice@example.com'
});
```

---

### `jj.status()`
Get the current working copy status.

**CLI equivalent**: `jj status`

**Returns**: `Promise<Status>`
```typescript
{
  workingCopy: Change;       // The change that is checked out
  modified: string[];
  added: string[];
  removed: string[];
  notRecorded: string[];     // Files on disk that the change does not get
  conflicts: Conflict[];     // Those that are not resolved
}
```

**Example**:
```javascript
const status = await jj.status();
console.log(`Current change: ${status.workingCopy.changeId}`);
console.log(`Modified files: ${status.modified.join(', ')}`);
```

---

### `jj.log(options?)`
Show the revision history.

**CLI equivalent**: `jj log`

**Parameters**:
```typescript
{
  revset?: string;       // Revset query (default: "all()")
  limit?: number;        // Maximum number of changes
  offset?: number;       // Skip N changes, before `limit` counts
  count?: boolean;       // Return only how many there are, without `limit` and `offset`
}
```

**Returns**: `Promise<Change[]>`
```typescript
{
  changeId: string;
  commitId: string;
  parents: string[];
  description: string;
  author: {
    name: string;
    email: string;
    timestamp: string;
  };
  timestamp: string;
  fileSnapshot?: Record<string, string>;  // See `read()` for the content of a file
}
```

Abandoned changes are in it too, with `abandoned: true`. To leave them out: `(await jj.log()).filter((change) => !change.abandoned)`, without `limit`.

`show()` gives the children too. For the empty changes, use the revset `empty()`.

**Example**:
```javascript
// Get all changes
const allChanges = await jj.log();

// Get last 10 changes
const recent = await jj.log({ limit: 10 });

// Query by author
const mine = await jj.log({ revset: 'mine()' });
```

---

### `jj.show(options?)`
Show details of a specific change.

**CLI equivalent**: `jj show`

**Parameters**:
```typescript
{
  change?: string;       // Change ID, name or revset for one change (default: "@")
  changeId?: string;     // The same
}
```

**Returns**: `Promise<Change & { children, bookmarks, operations }>`

`children` are change IDs, `bookmarks` names, and `operations` those in which it was the working copy or
a head.

**Example**:
```javascript
// Show working copy
const current = await jj.show();

// Show a specific change
const change = await jj.show({ change: 'main' });

// What it did
const diff = await jj.diff({ to: change.changeId });
```

---

### `jj.diff(options?)`
Show differences between revisions.

**CLI equivalent**: `jj diff`

**Parameters**:
```typescript
{
  from?: string;         // Source change ID (default: first parent of `to`)
  to?: string;           // Target change ID (default: the working copy)
  paths?: string[];      // Specific paths to diff
}
```

**Returns**: `Promise<DiffResult>`
```typescript
{
  from: string;          // Source changeId
  to: string;            // Target changeId
  files: Array<{
    path: string;
    status: 'added' | 'modified' | 'deleted';
    fromContent: string; // Whole file before ('' if added)
    toContent: string;   // Whole file after ('' if deleted)
  }>;
}
```

**Example**:
```javascript
// Diff working copy against parent
const diff = await jj.diff();

// Diff between two specific changes
const between = await jj.diff({
  from: olderChangeId,
  to: newerChangeId
});

// Diff specific files
const some = await jj.diff({
  paths: ['src/index.js', 'README.md']
});
```

---

### `jj.config.get(options)`, `jj.config.set(options)`, `jj.config.list()`
Manage repository configuration.

**CLI equivalent**: `jj config get`, `jj config set`, `jj config list`

The values are for this repository. The configuration files of `jj` are not read.

**Example**:
```javascript
// Get config value
const value = await jj.config.get({ name: 'user.name' });
// Note: 'key' is also accepted for backward compatibility

// Set config value
await jj.config.set({
  name: 'user.email',  // Recommended (also accepts 'key' for compatibility)
  value: 'alice@example.com'
});

// List all config
const config = await jj.config.list();
```

---

## Change Operations

### `jj.new(options?)`
Create a new change.

**CLI equivalent**: `jj new`

**Parameters**:
```typescript
{
  message?: string;           // Change description
  parents?: string[];         // Parent change IDs (default: ["@"])
  from?: string;              // One parent, as a change ID or a name
  insertAfter?: string;       // Insert as child of this change
  insertBefore?: string;      // Insert as parent of this change
  preserveSnapshot?: boolean; // Do not record the edits on disk in the current change
}
```

**Returns**: `Promise<{ changeId: string, conflicts?: Conflict[] }>`

With both `insertAfter` and `insertBefore`, the new change takes the place of `insertAfter` below the other change, as in `jj`. A parent of that change which is not `insertAfter` stays a parent, and the files of the changes above follow. If `insertBefore` is already below `insertAfter`, that would be a loop: `INVALID_OPERATION`. When none of `parents`, `from`, `insertAfter` and `insertBefore` is given, an option that `new()` does not know throws `INVALID_ARGUMENT`.

With several `parents`, the change starts with the files of all of them, merged as in `jj`. Where they differ on the same lines, or where one has a file and another one a directory, there is a conflict: it is in `conflicts` and in `conflicts.list()`, and a text gets markers. In a shallow Git clone that does not have the common commit, every file that differs is a conflict; its `message` says so. What such a change did itself is what `diff()`, `squash()`, `rebase()` and `restore()` compare with that merge, and not with the first parent.

**Example**:
```javascript
// Create new change on top of current
await jj.new({ message: 'Start new feature' });

// Insert change between two changes
await jj.new({
  message: 'Fix bug',
  insertAfter: 'parent-change-id',
  insertBefore: 'child-change-id'
});
```

---

### `jj.describe(options)`
Set the description of a change.

**CLI equivalent**: `jj describe`

**Parameters**:
```typescript
{
  message: string;       // New description
  changeId?: string;     // Change to describe (default: "@")
}
```

**Returns**: `Promise<{ changeId: string }>`

**Example**:
```javascript
await jj.describe({
  message: 'Add user authentication\n\nImplements login and logout functionality'
});
```

---

### `jj.commit(options?)`
Convenience method: describe current change and create a new one.

**CLI equivalent**: `jj commit` (approximately)

**Parameters**:
```typescript
{
  message: string;       // Description for current change
  nextMessage?: string;  // Description for new change
}
```

**Returns**: `Promise<{ changeId: string }>`

**Example**:
```javascript
await jj.commit({
  message: 'Implement login form',
  nextMessage: 'Start logout functionality'
});
```

---

### `jj.edit(options)`
Make a change the working copy.

**CLI equivalent**: `jj edit`

**Parameters**:
```typescript
{
  changeId: string;      // Change to edit
}
```

**Returns**: `Promise<{ changeId: string, notRestored?: string[], ... }>`

Files on disk that nothing tracks can be in the way of a file or a directory of the change.
They are recorded in the change that you leave and then replaced, and a warning names them;
`undo()` brings them back. Nothing is touched, and `notRestored` and a warning name the
files of the change that are not on disk, when something there

- is ignored, and the change that you leave does not track it,
- belongs to a nested repository, or is in `node_modules`,
- cannot be read, is over 2 GiB, or is a pipe or a socket,
- or is not tracked, with `autoSnapshot: false`.

For an ignored file, and with `autoSnapshot: false` for one that is not tracked, that is safe:
your file stays on disk, no command puts it in a change, `status()` has it in `notRecorded`, and
the change keeps its own version of the file. To get that version, move your file somewhere else and call
`restore({ from: changeId, paths })` with the ID of the change; to put yours in the change, call
`write({ path, data, track: true })`. For the others, the next command records what is on disk
under the names in the change instead, or the change without them. To keep that out, call
`undo()` before any other command, move them somewhere else, and try again. The warning says
which of the two it is.

**Ignored files belong to the working copy and not to a change**, as in `jj`. An ignored file
that nothing tracks stays on disk as it is when you check out another change, and no change
has it. Ignored are the names in `.gitignore`, `.git/info/exclude` and Git's own global file
(`core.excludesFile`, or `~/.config/git/ignore`). A file that a change tracks stays tracked when
a rule names it later. When a command takes a rule away, the files it named stay out, with a
warning; when you take it away yourself, they are recorded like any new file.

`new()`, `abandon()`,
`undo()`, `redo()` and `operations.restore()` do the same; `merge()` and `restore()` throw
`FILE_RESTORE_FAILED` instead and change nothing.

**The changes above** the one you edit get the same edits. A merge keeps what the change
takes back when another parent of the merge did the same and still does: a line, a file, a
deletion or a file mode. When you replace it with something new, or take back only a part of
the lines that both added, the merge has a conflict, as in `jj`. `squash()` and `abandon()`
are the same.

A merge that 1.15.0 or earlier made can lack work of its other parents. It gets the
new version there, or keeps all of the lines, without a conflict. One step that takes such a
line back and also changes the lines next to it, into more or fewer lines, counts as something
new, so the line goes from that merge too. To keep it, first take the line back and call
`describe()`, then change the lines next to it. The other order does not help.

**Example**:
```javascript
await jj.edit({ changeId: 'abc123' });
```

---

### `jj.squash(options?)`
Combine changes together.

**CLI equivalent**: `jj squash`

**Parameters**:
```typescript
{
  from?: string;         // Source change (default: "@")
  into?: string;         // Target change (default: parent of "@"; needed when from is another change)
  message?: string;      // New description for combined change
}
```

**Returns**: `Promise<{ changeId: string, conflicts: Conflict[], ... }>`, the target
change. When both changes edited the same lines of a file, the file gets conflict
markers, and `conflicts` lists it. Of a binary file the target keeps its version.

The changes above both changes are rebased. Edits to different lines of a file are put
together. Where a change above edited the same lines, added a file with the same name, or
edited a file that has a conflict now, its own version stays and no conflict is recorded.
A change above that does not edit a file with a conflict gets the markers too, and
`changes` of the conflict names it. All this also goes for `rebase()`.

For a new file with the same name, and a file that has a conflict now, its own version is
its whole old file. The diff of that change can then also take back other lines that came
from below. Look at it with `diff()` once the conflict is resolved.

When one side has a file or a link where the other side has a directory, the change keeps
its own, with everything that it has there: the target in `squash()`, the rebased change in
`rebase()`, and a change above both. That is a conflict of type `path`, whose `message`
says which side was kept. Any command that carries an edit to the changes above can record
one; it prints a warning then. See [conflicts.resolve()](#jjconflictsresolveoptions).

With `autoSnapshot: false`, files that nothing tracks stay on disk and are not recorded.

**Example**:
```javascript
// Squash current change into parent
await jj.squash();

// Squash specific change into another
await jj.squash({
  from: 'feature-change',
  into: 'main-change'
});
```

---

### `jj.split(options)`
Make two changes of one. The change keeps its ID and gets `description1`, and a new change on top of it gets `description2`.

**CLI equivalent**: `jj split`

**Parameters**:
```typescript
{
  changeId: string;      // Change to split
  description1?: string; // Description of the first part
  description2?: string; // Description of the second part, on top
  paths?: string[];      // Files and directories for the first part
}
```

With `paths`, the first part has only what the change did to these files and directories, and the second part has the rest. A name is taken as it is, there are no patterns. Without `paths`, the first part has everything, and the second does nothing. When the change does nothing to the paths, the first part is empty, and there is a warning.

As in `jj`, everything that was on the change goes onto the second part: the changes above it, its bookmarks, and the working copy. No file on disk changes. An option that `split()` does not know throws `INVALID_ARGUMENT`.

**Returns**: `Promise<{ original: Change, new: Change }>`

**Example**:
```javascript
const { original, new: second } = await jj.split({
  changeId: '@',
  description1: 'Feature',
  description2: 'Tests for the feature',
  paths: ['src']
});
```

---

### `jj.rebase(options)`
Move a change to a new parent. The changes above it follow.

The whole change moves. `paths` is ignored, without an error: to move some of the files only, call `split({ changeId, description1, description2, paths })` first, and rebase one of the two changes.

**CLI equivalent**: `jj rebase`

**Parameters**:
```typescript
{
  source: string;        // Change ID, name or revset for one change (also `changeId` or `from`)
  destination: string;   // The new parent, given the same way (also `newParent` or `to`)
}
```

**Returns**: `Promise<Change & { conflicts: Conflict[] }>`

**Example**:
```javascript
// Rebase the current change onto main
await jj.rebase({ source: '@', destination: 'main' });
```

---

### `jj.abandon(options?)`
Mark changes as abandoned. The changes above go onto the parents of the abandoned one, and lose what it did: a file that it added is not in them any more, and not on disk when the checked-out change is one of them. One that edited the same lines, or deleted the file, keeps its own version, and no conflict is recorded. `undo()` brings it all back.

**CLI equivalent**: `jj abandon`

**Parameters**:
```typescript
{
  changeId?: string;             // Change to abandon (default: "@")
  restoreDescendants?: boolean;  // Leave the files of the changes above as they are (default: false)
}
```

**Returns**: the abandoned change, with `newWorkingCopyChangeId` when it was checked out, and `conflicts` when there are any

**Example**:
```javascript
// Abandon current change
await jj.abandon();

// Abandon a specific change
await jj.abandon({ changeId: 'old-1' });
```

---

### `jj.converge(options)`
Auto-resolve divergent copies of a change — multiple visible commits sharing
one change id (see the `divergent()` revset) — into one. Handles **any
number** of divergent copies in a single call, not just a pair: for each
file path, only the distinct values that actually differ from the shared
base matter — 0 means nobody touched it, 1 means exactly one side (or
several copies agreeing on the same new value) changed it and that value
wins, 2+ is a genuine conflict between that many copies.

**CLI equivalent**: `jj converge` (jj v0.45.0+). Real jj's own CLI still
only converges one *change id* per invocation as of v0.45.1 (an explicit
TODO in its own source) — this package's changeId-at-a-time API already
matched that. Its underlying engine does resolve every divergent revision
of that one change id together, though, which is what N-way support here
matches.

**Parameters**:
```typescript
{
  changeId: string;  // The divergent changeId to converge (or pass a bare string)
}
```

**Returns**:
```typescript
Promise<{
  changeId: string;
  resolved: boolean;      // true if every copy was merged into one
  conflicts: Conflict[];  // non-empty only when resolved is false
  commitId?: string;      // present only when resolved is true
}>
```

Matches `merge()`'s own convention for ambiguous outcomes: a genuine
per-path conflict is **returned as data** (`resolved: false`), not thrown —
the conflict is also recorded, so `conflicts.list()` reflects it. A
conflict with more than two disagreeing copies carries `sides: { base,
versions }` instead of the usual `{ base, left, right }` — `versions` is
`Array<{ commitId, content }>`, one entry per distinct disagreeing value
(copies that agree with the base, or with each other, don't add extra
entries). What **does** throw: `NOT_DIVERGENT` — the changeId has no
divergent copies to converge.

**Example**:
```javascript
const result = await jj.converge({ changeId: divergentId });
if (result.resolved) {
  console.log('Converged to commit', result.commitId);
} else {
  console.log(`${result.conflicts.length} conflict(s) left unresolved`);
  for (const c of result.conflicts) {
    console.log(c.path, '-', c.sides.versions.length, 'disagreeing versions');
  }
}
```

---

### `jj.duplicate(options?)`
Make copies of changes. The working copy stays where it is.

**CLI equivalent**: `jj duplicate`

**Parameters**:
```typescript
{
  changeId?: string;               // One change (default: the working-copy change)
  changes?: string[];              // Or several
  destination?: string | string[]; // Put the copies on top of this (default: where the originals are)
}
```

Copies of changes that are on top of each other are on top of each other too. With `destination`, a copy whose original has none of the other changes below it goes there, and gets what the original did, merged with the files there as with `rebase()`. The description gets ` (duplicate)` at the end, unlike in `jj`.

**Returns**: `Promise<{ duplicated: Array<{ original: string, duplicate: string }>, changeIds: string[] }>`, and `conflicts` when there are any

**Example**:
```javascript
// Take two changes over to main
await jj.duplicate({ changes: ['feature-', 'feature'], destination: 'main' });
```

---

### `jj.restore(options)`
Restore paths from another revision.

**CLI equivalent**: `jj restore`

**Parameters**:
```typescript
{
  from?: string;         // Source revision (default: "@-")
  to?: string;           // Target revision (default: "@")
  paths?: string[];      // Specific files (default: all files of `from`)
  removeExtra?: boolean; // Also remove the files that `from` does not have (default: false)
}
```

`paths` takes the names of files. A directory in it restores nothing, unlike with `jj restore`, and there is no error: `restoredPaths` has what was restored.

Files that `from` does not have stay as they are, unlike with `jj restore`. With `removeExtra: true` they are removed as there: all of them, or only those in `paths`. Ignored files stay, and so does a new file that no command has recorded yet. `undo()` brings the removed files back, with the edits that they had. With `to`, the changes above that one follow.

**Returns**: `Promise<{ from: string, to: string, restoredPaths: string[] }>`, with `removedPaths` when `removeExtra` is set, and `conflicts` when there are any

**Example**:
```javascript
// Restore all files from parent
await jj.restore();

// Restore specific files
await jj.restore({
  from: 'main',
  paths: ['src/config.js']
});

// Make the working copy the same as main, also where main has no file
await jj.restore({ from: 'main', removeExtra: true });
```

---

### `jj.parallelize(options)`
Make changes siblings (parallel branches).

**CLI equivalent**: `jj parallelize`

**Parameters**:
```typescript
{
  changes: string[];     // Changes to make siblings (minimum 2)
  parent?: string;       // Common parent, below all of them (default: the common
                         // ancestor; of changes on top of each other, the parent of the lowest)
}
```

**Returns**: `Promise<{ parallelized: object[], parent: string, conflicts?: Conflict[] }>`

`parallelized` has `{ changeId, oldParents, newParent }` for each change, or
`{ changeId, alreadyParallel: true }`.

**Example**:
```javascript
await jj.parallelize({
  changes: ['feature-1', 'feature-2', 'feature-3'],
  parent: 'main'
});
```

---

### `jj.next(options?)`, `jj.prev(options?)`
Navigate between changes.

**CLI equivalent**: `jj next`, `jj prev`

**Parameters**:
```typescript
{
  offset?: number;       // How many changes to go (default: 1)
}
```

**Returns**: `Promise<{ from: string, to: string, changeId: string, offset: number }>`. `changeId` is the
same as `to`.

**Example**:
```javascript
// Move to child change
await jj.next();

// Move to parent change
await jj.prev();
```

---

### `jj.absorb(options?)`
Automatically merge working copy changes into their ancestor changes based on line-level tracking.

**CLI equivalent**: `jj absorb` / `git absorb`

**Parameters**:
```typescript
{
  dryRun?: boolean;      // Preview changes without applying (default: false)
  changeId?: string;     // Absorb only into this change (also `destination`)
  paths?: string[];      // Absorb only these files and directories
}
```

**Returns**: `Promise<{ absorbed?: boolean, affectedChanges: string[], wouldAbsorb?: boolean, preview?: object }>`.
With `dryRun`, `preview` has the files that each change would get.

**Example**:
```javascript
// Create a change
await jj.write({ path: 'file.txt', data: 'line 1\nline 2\nline 3' });
await jj.describe({ message: 'Add file' });

// Create new working copy and modify
await jj.new({ message: 'Fixes' });
await jj.write({ path: 'file.txt', data: 'line 1 fixed\nline 2\nline 3' });

// Absorb automatically merges "line 1 fixed" back into ancestor
const result = await jj.absorb();
console.log(result.absorbed); // true
console.log(result.affectedChanges); // ['ancestor-change-id']

// Preview mode
const preview = await jj.absorb({ dryRun: true });
console.log(preview.wouldAbsorb); // true
```

With `dryRun`, there is `wouldAbsorb` and no `absorbed`.

**Use Cases**:
- Fix typos in previous changes without manual rebasing
- Automatically organize working copy modifications into ancestors
- Streamline iterative development workflows

**Algorithm**:
1. Compare each modified file with the parent change, line by line
2. Changed and deleted lines go to the ancestor that wrote them
3. Added lines go to the ancestor that wrote the lines around them
4. Added lines between lines of two ancestors stay in the working copy. So do lines
   that replace lines of two ancestors, unless there are as many new lines as old ones
5. Descendants of the updated ancestors get the same lines

Ancestors that are pushed already are changed too. In particular, `absorb()` right after
`git.init()` in an existing Git repository can rewrite the commit that was checked out.

A binary file goes as a whole to the ancestor that wrote it last. Files on disk do not
change.

---

### `jj.bisect.*`
Binary search to find the first change that introduced a bug.

**CLI equivalent**: `jj bisect` (its `run` has no equivalent here)

#### `jj.bisect.start(options)`
Start a bisect session.

**Parameters**:
```typescript
{
  good: string;  // Known good change ID
  bad: string;   // Known bad change ID
}
```

**Returns**: `Promise<{ active: boolean, good: string[], bad: string[], current: string, remaining: number }>`

**Example**:
```javascript
const session = await jj.bisect.start({
  good: 'change1-id', // Known working state
  bad: 'change4-id'   // Known broken state
});

console.log(session.current); // Middle change to test
console.log(session.remaining); // Estimated steps remaining (log2)
```

#### `jj.bisect.good()`, `jj.bisect.bad()`, `jj.bisect.skip()`
Mark current change as good/bad or skip it.

**Returns**: `Promise<{ active: boolean, good: string[], bad: string[], current: string, remaining: number, found?: boolean, firstBad?: string }>`

**Example**:
```javascript
// Test current change
const current = await jj.bisect.status();
console.log(`Testing ${current.current}`);

// Mark as good or bad
await jj.bisect.good(); // If test passes
// OR
await jj.bisect.bad(); // If test fails
// OR
await jj.bisect.skip(); // If can't test this change

// Continue until found
let status = await jj.bisect.status();
while (status.active && !status.found) {
  // Run test on status.current
  const testPassed = runTest();
  await (testPassed ? jj.bisect.good() : jj.bisect.bad());
  status = await jj.bisect.status();
}

if (status.found) {
  console.log(`First bad change: ${status.firstBad}`);
}
```

#### `jj.bisect.status()`
Get current bisect session status.

**Returns**: `Promise<{ active: boolean, good?: string[], bad?: string[], current?: string, remaining?: number, found?: boolean, firstBad?: string }>`

#### `jj.bisect.reset()`
End bisect session.

**Returns**: `Promise<{ active: boolean }>`

**Complete Example**:
```javascript
// Start bisect
await jj.bisect.start({ good: goodChangeId, bad: badChangeId });

// Bisect loop
let status = await jj.bisect.status();
while (status.active && !status.found) {
  console.log(`Testing ${status.current} (${status.remaining} steps remaining)`);

  // Get change content and test
  await jj.edit({ changeId: status.current });
  const testResult = await runYourTests();

  // Mark result
  if (testResult.passed) {
    await jj.bisect.good();
  } else {
    await jj.bisect.bad();
  }

  status = await jj.bisect.status();
}

// Check result
if (status.found) {
  console.log(`Bug introduced in: ${status.firstBad}`);
  const badChange = await jj.show({ change: status.firstBad });
  console.log(`Description: ${badChange.description}`);
}

// Clean up
await jj.bisect.reset();
```

---

## File Operations

### `jj.file.write(options)` / `jj.write(options)`
Write file to working copy.

**CLI equivalent**: File modification (implicit in JJ CLI)

**Parameters**:
```typescript
{
  path: string;          // File path
  data: string | Uint8Array;  // File content
  track?: boolean;       // Put an ignored file in the change too (default: false)
}
```

**Returns**: `Promise<{ path, size, mode, mtime, type }>`. `mtime` is a `Date`, and `type` is `'text'` or
`'binary'`, as `data` was.

A file that `.gitignore` names, and that the change does not track, is written to disk only. With
`track: true` it is in the change, as with `jj file track --include-ignored`.

A string is written as UTF-8. For another encoding, pass bytes.

**Example**:
```javascript
// Write text file
await jj.write({
  path: 'README.md',
  data: '# My Project\n\nWelcome!'
});

// Write binary file
await jj.write({
  path: 'image.png',
  data: imageBuffer
});
```

---

### `jj.file.show(options)` / `jj.read(options)`
Read file content from any revision.

**CLI equivalent**: `jj file show`

**Parameters**:
```typescript
{
  path: string;          // File path
  changeId?: string;     // Change to read from (default: "@")
  encoding?: string;     // Text encoding (default: 'utf-8')
}
```

**Returns**: `Promise<string | Uint8Array>`

**Example**:
```javascript
// Read from working copy
const content = await jj.read({ path: 'README.md' });

// Read from specific change
const old = await jj.read({
  path: 'config.json',
  changeId: 'main'
});
```

---

### `jj.file.list(options?)` / `jj.listFiles(options?)`
List tracked files.

**CLI equivalent**: `jj file list`

**Parameters**:
```typescript
{
  changeId?: string;     // Change to list (default: "@")
}
```

**Returns**: `Promise<string[]>`

**Example**:
```javascript
// List all files
const files = await jj.listFiles();

// Only some of them
const jsFiles = files.filter((name) => name.endsWith('.js'));
```

---

### `jj.file.move(options)` / `jj.move(options)`
Move or rename a file.

**CLI equivalent**: File rename (implicit in JJ CLI)

**Parameters**:
```typescript
{
  from: string;          // Source path
  to: string;            // Destination path
  track?: boolean;       // Keep tracking it under an ignored name (default: false)
}
```

**Returns**: `Promise<MoveResult>`

Under a name that `.gitignore` has, the file is not in the change any more, and a warning says
so. With `track: true` it stays in the change.

An ignored file that you move onto a name that the change tracks replaces that file, so its
content gets into the change and its commit with the next command. A warning names both files
before anything is moved. `undo()` before that command takes the move back.

**Example**:
```javascript
await jj.move({
  from: 'old-name.js',
  to: 'new-name.js'
});
```

---

### `jj.file.remove(options)` / `jj.remove(options)`
Remove a file.

**CLI equivalent**: File deletion (implicit in JJ CLI)

**Parameters**:
```typescript
{
  path: string;          // File to remove
}
```

**Returns**: `Promise<RemoveResult>`

**Example**:
```javascript
await jj.remove({ path: 'deprecated.js' });
```

---

### `jj.file.annotate(options)`
Show which change a file comes from, for each line.

Unlike with `jj file annotate` and `git blame`, all lines get the same change: the nearest one that has the file, which is `changeId` itself when the file is in it. To find the change that modified a line, compare the versions with `file.show()` or `diff()`.

**CLI equivalent**: `jj file annotate`

**Parameters**:
```typescript
{
  path: string;          // File to annotate
  changeId?: string;     // Change to annotate (default: "@")
}
```

**Returns**: `Promise<object[]>`
```typescript
{
  lineNumber: number;
  content: string;
  changeId: string;
  author: { name: string; email: string; timestamp: string };
  timestamp: string;
}
```

**Example**:
```javascript
const annotations = await jj.file.annotate({
  path: 'src/index.js'
});

annotations.forEach(line => {
  console.log(`${line.lineNumber}: ${line.author.name} - ${line.content}`);
});
```

---

### `jj.file.chmod(options)`
Change file permissions (Node.js only).

**CLI equivalent**: `jj file chmod`

**Parameters**:
```typescript
{
  path: string;          // File path
  mode: number | string; // Permissions (e.g., 0o755 or '755')
}
```

**Returns**: `Promise<{ path: string, mode: number, modeOctal: string }>`

**Example**:
```javascript
// Make file executable
await jj.file.chmod({
  path: 'script.sh',
  mode: 0o755
});
```

---

### `jj.file.track()`, `jj.file.untrack()`
**Not needed in JavaScript** - files that are not ignored are tracked automatically.

**CLI equivalent**: `jj file track`, `jj file untrack`

These methods throw helpful errors explaining that explicit file tracking is not needed in JavaScript environments. Files are automatically tracked when written with `jj.write()` and untracked when removed with `jj.remove()`. That does not go for an ignored name that the change does not track: `jj.write()` puts such a file on disk only. To track it, call `jj.write({ path, data, track: true })`; `jj.writeStream()` and `jj.move()` take `track: true` too.

---

## Bookmark Operations

### `jj.bookmark.list(options)`
List the local bookmarks. With `allRemotes: true`, also those of remotes, such as `origin/main`.

**CLI equivalent**: `jj bookmark list`, `jj bookmark list --all-remotes`

**Returns**: `Promise<Bookmark[]>`
```typescript
{
  name: string;
  changeId: string;
  remote: string | null; // For remote bookmarks
  commitId?: string;     // For remote bookmarks: where the remote has the branch
  tracking?: { remote: string; ref: string };  // For a local one with `bookmark.track()`
}
```

**Example**:
```javascript
// List the local bookmarks
const bookmarks = await jj.bookmark.list();

// Only those of a remote
const all = await jj.bookmark.list({ allRemotes: true });
const remote = all.filter((bookmark) => bookmark.remote === 'origin');
```

---

### `jj.bookmark.set(options)`
Create a bookmark. Unlike with `jj bookmark set`, a name that exists already throws `BOOKMARK_EXISTS`, also with the same target: use `bookmark.move()`.

**CLI equivalent**: `jj bookmark set`

**Parameters**:
```typescript
{
  name: string;          // Bookmark name
  changeId: string;      // Target change (also `target`, `change` or `revision`)
}
```

**Returns**: `Promise<{ name: string, changeId: string }>`

**Example**:
```javascript
await jj.bookmark.set({
  name: 'main',
  changeId: 'abc123'
});
```

---

### `jj.bookmark.create(options)`
Create a new bookmark (fails if exists).

**CLI equivalent**: `jj bookmark create`

**Parameters**:
```typescript
{
  name: string;          // Bookmark name
  changeId?: string;     // Target change (default: "@")
}
```

**Returns**: `Promise<{ name: string, changeId: string }>`

**Example**:
```javascript
// Create new feature bookmark
await jj.bookmark.create({
  name: 'feature/login'
});
```

---

### `jj.bookmark.move(options)`
Move a bookmark to a new change.

**CLI equivalent**: `jj bookmark move`

**Parameters**:
```typescript
{
  name: string;          // Bookmark name
  to: string;            // New target change
}
```

**Returns**: `Promise<{ name: string, from: string, to: string }>`

**Example**:
```javascript
await jj.bookmark.move({
  name: 'main',
  to: 'new-change-id'
});
```

---

### `jj.bookmark.delete(options)`
Delete a bookmark.

**CLI equivalent**: `jj bookmark delete`

**Parameters**:
```typescript
{
  name: string;          // Bookmark to delete
}
```

**Returns**: `Promise<{ deleted: string }>`

**Example**:
```javascript
await jj.bookmark.delete({ name: 'old-feature' });
```

---

### `jj.bookmark.rename(options)`
Rename a bookmark.

**CLI equivalent**: `jj bookmark rename`

**Parameters**:
```typescript
{
  oldName: string;       // Current name
  newName: string;       // New name
}
```

**Returns**: `Promise<{ oldName: string, newName: string, changeId: string }>`

**Example**:
```javascript
await jj.bookmark.rename({
  oldName: 'feature/old',
  newName: 'feature/new'
});
```

---

### `jj.bookmark.track(options)`, `jj.bookmark.untrack(options)`, `jj.bookmark.forget(options)`
Manage remote bookmark tracking.

**CLI equivalent**: `jj bookmark track`, `jj bookmark untrack`, `jj bookmark forget`

`remote` is `'origin'` when it is left out. `track()` makes the local bookmark when there is none. When Git has a branch of that name with other commits, `git.import()` makes it, at that branch, and the result of `track()` says so in `suggestion`. From then on, `git.fetch()` and `git.import()` move it along with the remote, see `git.fetch()`.

**Example**:
```javascript
// Track remote bookmark
await jj.bookmark.track({
  name: 'main',
  remote: 'origin'
});

// Untrack remote bookmark
await jj.bookmark.untrack({
  name: 'feature'
});

// Forget remote bookmark
await jj.bookmark.forget({
  name: 'deleted-branch',
  remote: 'origin'
});
```

---

## Workspace Operations

### `jj.workspace.add(options)`
Create a new workspace.

**CLI equivalent**: `jj workspace add`

**Parameters**:
```typescript
{
  path: string;          // Filesystem path; a relative path is resolved against
                         // the process's working directory, not the repository
  name?: string;         // Workspace name
  changeId?: string;     // Change to check out (default: the working copy)
}
```

**Returns**: `Promise<Workspace>`, including its `id`

**Example**:
```javascript
const workspace = await jj.workspace.add({
  name: 'feature-workspace',
  path: '/path/to/workspace'
});
```

Open the main repository to work with it. `createJJ()` with the directory of another workspace throws `NOT_MAIN_WORKSPACE` at the first call, and names the directory to open.

---

### `jj.workspace.list()`
List all workspaces.

**CLI equivalent**: `jj workspace list`

**Returns**: `Promise<Workspace[]>`
```typescript
{
  id: string;
  name: string;
  path: string;
  changeId: string | null;
  created: string;
}
```

**Example**:
```javascript
const workspaces = await jj.workspace.list();
workspaces.forEach(ws => {
  console.log(`${ws.name}: ${ws.path} (${ws.changeId})`);
});
```

---

### `jj.workspace.remove(options)`
Remove a workspace and its directory.

**CLI equivalent**: `jj workspace remove`

**Parameters**:
```typescript
{
  id: string;            // Workspace ID, as returned by add() or list()
  force?: boolean;       // Delete even if files were added or changed
}
```

Without `force`, a workspace holding anything other than what `add()` wrote
there is left alone and `WORKSPACE_NOT_EMPTY` is thrown.

**Returns**: `Promise<{ removed: true }>`

**Example**:
```javascript
await jj.workspace.remove({ id: workspace.id });
```

---

### `jj.workspace.rename(options)`
Rename a workspace.

**CLI equivalent**: `jj workspace rename`

**Parameters**:
```typescript
{
  workspace: string;     // Workspace ID, as returned by add() or list()
  newName: string;
}
```

**Returns**: `Promise<Workspace>`

**Example**:
```javascript
await jj.workspace.rename({
  workspace: workspace.id,
  newName: 'new-name'
});
```

---

### `jj.workspace.root()`
Get the current workspace root path.

**CLI equivalent**: `jj workspace root`

**Returns**: `Promise<string>`

**Example**:
```javascript
const root = await jj.workspace.root();
console.log(`Workspace root: ${root}`);
```

---

### `jj.workspace.updateStale(options?)`
Update stale workspaces.

**CLI equivalent**: `jj workspace update-stale`

**Parameters**:
```typescript
{
  workspace?: string;    // ID or name of one workspace (default: all stale)
}
```

**Returns**: `Promise<{ updated: number, workspaces: Array<{ id: string, name: string }> }>`

**Example**:
```javascript
const result = await jj.workspace.updateStale();
console.log(`Updated ${result.updated} workspaces`);
```

---

### `jj.workspace.forget(options)`
Forget a workspace without deleting files.

**CLI equivalent**: `jj workspace forget`

**Parameters**:
```typescript
{
  id: string;            // Workspace ID, as returned by add() or list()
}
```

**Returns**: `Promise<{ forgotten: true }>`

**Example**:
```javascript
await jj.workspace.forget({ id: workspace.id });
```

---

## Sparse Patterns

### `jj.sparse.set({ patterns })`, `add()`, `remove()`, `reset()`, `clear()`, `list()`

Limit the working copy to the files that match, for example `jj.sparse.set({ patterns: ['src/**'] })`. A pattern is a path, a directory with a trailing slash, or has `*` and `**`. `'src'` without the slash matches only a file with that name.

**This deletes files from disk**, as `jj` does: those that get outside the patterns. Before that, the working copy is recorded, with your edits and with new files that are not ignored. A file is deleted only when the change has exactly its content. `sparse.reset()`, wider patterns and `undo()` write the files again. These stay on disk:

- files that nothing tracks: ignored ones, and with `autoSnapshot: false` every file that you did not track,
- a file that another program changed while the method ran. `notRestored` has it,
- every `.gitignore`, unlike in `jj`. Without it, Git and other tools would take the private files that it names for ordinary ones.

Do not call `git add -A` or `git commit -a` with patterns set: Git knows nothing about them, and records the files outside as deleted.

A change keeps its files outside the patterns. Nothing looks at what you put on disk there: `edit()`, `new()` and `undo()` neither write nor delete it. `write()`, `remove()`, `moveFile()`, `restore()`, `merge()` and conflict resolution throw `FILE_NOT_IN_SPARSE` if they would change one. To read one, name the change by its ID or a bookmark, as in `read({ path, changeId })`: without it, or with `'@'`, `read()` throws that too.

The methods that change the patterns record the working copy first, and then write the files that are inside again as the change has them. They return `{ patterns, notRestored? }`: `notRestored` has the files that another program changed meanwhile, which stay as they are. When such a file is inside the patterns, for example after `reset()`, `status()` has it in `notRecorded`. One outside them is only in `notRestored`. The change keeps its version until `write({ path, data, track: true })` or `restore()` of the file.

---

## Git Operations

### `jj.git.init(options?)`
Create `.jj`, and `.git` when there is none.

In a Git repository that has commits, the working copy becomes a new change on top of
the commit that is checked out. No branch moves, and the Git index and your files stay
as they are; only `.jj/` is added to `.gitignore`. The next command that records the
change, such as `describe()`, makes a commit on top of it and moves the current branch
there. Later ones make that commit again, as `git commit --amend` does, and `new()` adds
one. With a detached `HEAD`, only `HEAD` moves.

Throws, and changes nothing:
- `ALREADY_INITIALIZED` when there is a `.jj` repository, also one made by `jj`. Open
  your own with `createJJ()`. One that an earlier `init()` did not finish is started
  again.
- `GIT_OBJECT_MISSING` when the commit that `HEAD` is at is not in the repository.
- `GIT_WORKTREE_NOT_SUPPORTED` in a directory made by `git worktree add`.
- `GIT_FORMAT_NOT_SUPPORTED` for a Git repository with SHA-256 object IDs or a reftable.
- `GIT_SPARSE_CHECKOUT` when `git sparse-checkout` left files out of the directory, or Git was
  told to skip one that is missing (`git update-index --skip-worktree`). The
  next commit would delete them. All methods that make commits throw it too. Run
  `git sparse-checkout disable` first.

The commit that was checked out is a change like any other afterwards. `edit()` alone
leaves its commit as it is. `absorb()`, `squash()`, or `describe()` of that change can
rewrite it, also when it is pushed already; the remote then rejects the next push.

**CLI equivalent**: `jj git init`

**Parameters**:
```typescript
{
  userName?: string;
  userEmail?: string;
  colocated?: boolean;   // Create colocated .git (default: true)
}
```

**Returns**: `Promise<void>`

**Example**:
```javascript
await jj.git.init({
  userName: 'Alice',
  userEmail: 'alice@example.com'
});
```

---

### `jj.git.clone(options)` / `jj.git.fetch(options)` / `jj.git.push(options)`
Git remote operations.

**CLI equivalent**: `jj git clone`, `jj git fetch`, `jj git push`

**Example**:
```javascript
// Clone into a directory below the one of `jj`, which need not be a repository itself
const { directory } = await jj.git.clone({
  url: 'https://github.com/user/repo.git',
  dir: 'repo',           // Default: the last part of the URL
  depth: 1,              // Shallow clone
  singleBranch: true
});

// The working copy is a new change on top of the commit that is checked out
const clone = await createJJ({ fs, dir: directory, git, http });
await clone.log();

// Fetch all branches of the remote
await jj.git.fetch({ remote: 'origin' });

// Merge what was fetched, as `git pull` does
await jj.new({ parents: ['@', 'origin/main'], message: 'Merge main' });
// Or put your change on top of it
// await jj.rebase({ source: '@', destination: 'origin/main' });

// Push to remote
await jj.git.push({
  remote: 'origin',
  refs: ['main'],
  force: false
});
```

**As `git pull` does**, when a bookmark tracks the branch:
```javascript
await jj.bookmark.track({ name: 'main', remote: 'origin' }); // once

await jj.git.fetch({ remote: 'origin' });  // moves the bookmark `main`
await jj.new({ parents: ['main'] });       // gets the files. With work of your own, in place of it:
// await jj.rebase({ source: '@', destination: 'main' });
await jj.git.export();                     // takes the other branches in Git along
```
In this order, as `git.export()` moves no files on disk. Before `new()` or `rebase()`, it leaves the branch that is checked out where it is, names it in `left`, and prints a warning.

**Remote bookmarks**: each branch that was fetched has a bookmark, `main@origin` as in `jj`, or `origin/main` as in Git. Both work wherever a method takes a change, and in revsets. A tag or a local bookmark of the same text comes first. When the name of a remote has a slash too, `a/b/c` can be two bookmarks: write `c@a/b`. `bookmark.list({ allRemotes: true })` has them, with `remote` and `commitId`. `git.init()`, `git.import()` and `git.push()` update them too, and `git.export()` makes no branches of them. `log()` shows such a commit without its name only when something here refers to it, such as a merge.

**What a fetch does to your bookmarks**: nothing, except to those that track one, see `bookmark.track()`. Such a bookmark goes on with the branch of the remote, also when that was forced to another commit, and goes when the branch was deleted. When you moved it too, it stays, unless the remote only has more on top of it. The result names them: `created`, `moved`, `deleted`, and `diverged` for those that were moved on both sides. Somebody can also have made a commit with Git on the local branch of that name. Until `git.import()` has seen it, the bookmark stays and is in `diverged` too, as `git.export()` would take that commit off the branch.

**What is pruned**: branches that the remote has deleted, when the `fetch` setting of the remote covers them. They are in `prunedRefs`. Their commits stay. Something else under `refs/remotes/origin/` stays, such as `origin/pr/7` after `git fetch origin refs/pull/7/head:refs/remotes/origin/pr/7`, and so does what cannot be told: a branch that no fetch of isomorphic-jj has seen on the remote, and whose log in Git does not say where it came from. `git remote prune origin` takes all of them.

**`refs`**: the result has only these branches then, and nothing is pruned. Everything else is fetched all the same, unless `singleBranch` is set.

**Undo**: `undo()` of a fetch takes back the bookmarks and the refs in Git. A ref that Git has moved since stays where it is, and `restoredState.leftRefs` names it. What was downloaded stays in `.git`. A push cannot be undone.

---

### `jj.git.import()`, `jj.git.export()`
Sync between Git and JJ.

**CLI equivalent**: `jj git import`, `jj git export`

**Example**:
```javascript
// Import Git refs to JJ
await jj.git.import();

// Export JJ bookmarks to Git
await jj.git.export();
```

`git.export()` records the working copy first, as `describe()` does, so the branches get what `merge()`, `restore()` and `write()` did. **So a bookmark on the working-copy change also gets every new file in the directory that is not ignored, such as a scratch file or an `.env` that no `.gitignore` names, and the removal of files you deleted.** With `autoSnapshot: false`, files that nothing tracks are left out. It does not record anything, and prints a warning, after a commit made with Git that the working copy is not on, or in a sparse checkout made with Git. `git.push()` sends the branches as they are: call `git.export()` before it.

The branch that is checked out follows the working copy. A bookmark stays where it is until you move it. When the two have come apart and the bookmark was not moved since the last import or export, `git.export()` leaves the branch alone and returns `left: [{ ref, commitId, bookmarkCommitId }]`. It prints a warning unless the branch is the checked-out one with your newer changes. `bookmark.move()` or `git.import()` brings the bookmark to the branch, and `git.export({ force: 'main' })`, or a list of names, takes the branch to the bookmark, which takes the other commits off it. After `git.fetch()` moved a bookmark, its branch goes forward, or along when the remote was forced. A branch with commits that the remote never had is in `left` too, such as the checked-out one with your changes: put them on top with `rebase()`, or merge both with `new({ parents })`, and then call `bookmark.move()`. So is the checked-out branch while the working copy is not on top of where the bookmark went: call `new({ parents: ['main'] })` first. When you moved the bookmark of that branch yourself, or with `force`, the branch goes there, and `git.export()` warns that the files on disk and the Git index are those of another commit until `new()`.

**Commits made with Git**: after `git commit`, `git commit --amend`, `git merge`, `git rebase`, `git pull`, or a switch to a branch with commits of its own, `HEAD` is at a commit that the working copy is not on top of. The next commit would take that one off the branch, so `describe()`, `commit()`, `new()` and the other methods that make commits throw `GIT_HEAD_MOVED` and change nothing. `status()` and `diff()` work, but do not record files then. Go on from the commit like this:

```javascript
await jj.git.import();
const commitId = '…'; // error.context.commitId, or `git rev-parse HEAD`
const change = (await jj.log({ revset: 'all()' })).find((c) => c.commitId === commitId);
await jj.new({ parents: [change.changeId] });
```

`git.import()` alone is not enough: the working copy has to be on top of the commit. Instead of `new()`, `rebase({ changeId, newParent })` puts your change on it. `edit()` on an imported commit changes that commit: the next command that records a change to its files makes it again, with the same message, author and dates, as `git commit --amend` does. `undo()` of `new()` or `rebase()` protects the commit again.

**All commits of the Git history**: `git.init()` and `git.import()` make a change of the newest commit of each branch only, and `log()` ends there. With `createJJ({ gitHistory: true })`, `log()`, `show()` and revsets have the commits below those too, and what was fetched from remotes, as in `jj`. So `log()` of a repository with 50,000 commits returns 50,000 entries: give it a `limit` or a revset. Version 3.0 will turn this on.

A commit from Git that others are built on can be read, and be a parent in `new()`, but not be changed: `describe()`, `edit()`, `abandon()` and the like throw `IMMUTABLE`. `duplicate()` makes a copy that can. In a shallow clone, the history ends where the clone does.

Differences from `jj`, with the option too:

- `jj` also keeps the commits of the main branch of the remote, of tags and of remote bookmarks that nothing tracks from being changed. Here, the newest commit of a branch can be changed.
- Change IDs are the ones that `jj` gives these commits, except for the newest commit of a branch when it was imported without the option. That one has a random ID.

With `createJJ({ followHead: true })` none of that is needed. The next major version will turn it on. When Git has moved `HEAD`, the next command first does what `jj` does:

- It calls `git.import()`, and puts a new change on top of the commit that `HEAD` is at. That is an operation of its own, `follow Git HEAD to ...`.
- Nothing on disk changes. What differs from the commit there is in the new change.
- The change that was checked out before stays as it was recorded last. It is abandoned when it has no description, no changed file, no bookmark or tag, and nothing on top.
- The branch stays at the commit until a command records the new change.

It does so after `git switch` and `git reset` to an earlier commit too. `undo()`, `redo()` and `operations.*` do not follow `HEAD`. After `undo()` of that operation, the next other command follows it again, as the commit would be taken off its branch otherwise: open the repository without the option to stay where you are.

Without the option, what you changed since the last `describe()` is in the change that was checked out before, also when the Git commit has it too. A switch to an older branch, a new branch and `git reset` to an earlier commit need none of this.

A Git commit has exactly the files that its change tracks. An ignored file is tracked only when Git tracked it before `git.init()` or in an imported commit, or when you asked for it with `track: true`, so any other one stays out, also when a parent has a file with that name. The files on disk and the Git index have no part in it; what you staged yourself stays staged. When a commit made by 1.15.0 or earlier does not have the content of its change, `git.export()` and `git.push()` print a warning and return `mismatched: [{ changeId, commitId, files }]`. They also print a warning for every change whose files have the markers of an unresolved conflict, because its commit has them too, and for every change with an open conflict of type `path`, because its commit has only one side. `git.push()` checks the changes that it pushes and those below them. `git.export()` checks those of all bookmarks and of the checked-out Git branch.

---

### `jj.git.remote.add()`, `jj.git.remote.list()`, `jj.git.remote.remove()`, etc.
Git remote management.

**CLI equivalent**: `jj git remote add`, `jj git remote list`, etc.

**Example**:
```javascript
// Add remote
await jj.git.remote.add({
  name: 'origin',
  url: 'https://github.com/user/repo.git'
});

// List remotes
const remotes = await jj.git.remote.list();

// Remove remote
await jj.git.remote.remove({ name: 'old-origin' });

// Rename remote
await jj.git.remote.rename({
  oldName: 'origin',
  newName: 'upstream'
});

// Change URL
await jj.git.remote.setUrl({
  name: 'origin',
  url: 'https://github.com/new/repo.git'
});
```

---

### `jj.git.root()`
Get the root directory of the repository, and its Git directory.

**CLI equivalent**: `jj git root`

**Returns**: `Promise<{ root: string, gitDir: string }>`

**Example**:
```javascript
const { root, gitDir } = await jj.git.root();
console.log(`Git root: ${root}`);
```

---

### `jj.remote.*` - Convenience Aliases
`jj.remote.fetch()`, `jj.remote.push()` and `jj.remote.add()` do the same as `jj.git.fetch()`,
`jj.git.push()` and `jj.git.remote.add()`.

**Example**:
```javascript
// These are equivalent:
await jj.git.fetch({ remote: 'origin' });
await jj.remote.fetch({ remote: 'origin' });
```

---

## Conflict Management

### `jj.merge(options)`
Merge a change into the working copy. For a change with several parents, as `jj new a b` makes,
use `jj.new({ parents: [a, b] })`.

**CLI equivalent**: N/A (`jj merge` was removed from `jj`)

**Parameters**:
```typescript
{
  source: string;        // Change ID, name or revset for one change
  dest?: string;         // Only the working copy; another change is an error
  dryRun?: boolean;      // Report the conflicts, and write nothing
  drivers?: MergeDrivers; // Merge drivers for this merge only
}
```

**Returns**: `Promise<{ merged: boolean, conflicts: Conflict[], base: string, left: string, right: string, dryRun?: boolean }>`

**Example**:
```javascript
const result = await jj.merge({ source: 'feature' });

if (result.conflicts.length > 0) {
  console.log('Merge has conflicts - use conflict API to resolve');
}
```

---

### `jj.conflicts.list()`
List all conflicts in working copy.

**CLI equivalent**: `jj resolve --list` (concept)

When a command gives a change other files, the changes above it follow. If one of those changed the same lines of a file, deleted it, or has one that is not text, it keeps its version. That is not a conflict in this list, unlike in `jj`. The result of the command names it instead, for example `keptVersions: [{ changeId, path: 'logo.png' }]`. All methods that can do this have the field, `status()` and `describe()` too, as they record what is on disk; it is only there when this happened. The other version is in the change below.

**Returns**: `Promise<Conflict[]>`
```typescript
{
  conflictId: string;
  path: string;
  type: 'content' | 'path' | 'add-add' | 'delete-modify' | 'modify-delete';
  sides: {               // A side that does not have the file is left out
    base?: string;
    left?: string;       // 'ours'
    right?: string;      // 'theirs'
  };
  changes?: string[];    // The changes in which the file has the conflict markers
  files?: {              // Type 'path' only: what each side has there, by file path
    left: Record<string, string>;   // Kept
    right: Record<string, string>;
  };
}
```

**Example**:
```javascript
const conflicts = await jj.conflicts.list();
console.log(`Found ${conflicts.length} conflicts`);
```

A conflict of type `path` leaves no markers in a file. It goes off the list when the change has exactly the `right` side there, for example because you put it there by hand and called `describe()`, and when its change is abandoned. After `undo()` it is there again. For anything else, call `conflicts.resolve()` or `conflicts.markResolved()`.

---

### `jj.conflicts.markers(options)`
Get conflict markers for a conflict.

**CLI equivalent**: N/A (programmatic API)

**Parameters**:
```typescript
{
  conflictId: string;
}
```

**Returns**: `Promise<string>`

**Example**:
```javascript
const markers = await jj.conflicts.markers({
  conflictId: 'conflict-123'
});
console.log(markers);
// <<<<<<< ours
// our content
// =======
// their content
// >>>>>>> theirs
```

---

### `jj.conflicts.resolve(options)`
Resolve a single conflict, in every change that has its markers. The file on disk is
written when the checked-out change is one of them.

A conflict of type `path`, between a file and a directory, has no markers, and
`conflicts.markers()` throws `INVALID_CONFLICT_TYPE` for it. `strategy: 'ours'` leaves the
change as it is, and `strategy: 'theirs'` puts the other side in the place; the changes above
follow. With `resolution`, there is a file with that content.

When one side deleted the file and the other one changed it, `'ours'` or `'theirs'` for the side
that deleted it deletes the file, on disk and in the change. `undo()` brings it back.

A file that you put at the path yourself, for example where the merge had deleted it, is recorded
and replaced, with a warning, and `undo()` brings it back. One that is ignored, or with
`autoSnapshot: false` one that nothing tracks, stays: `resolve()` throws `FILE_RESTORE_FAILED`,
and `resolveAll()` prints a warning and resolves the others.

**CLI equivalent**: N/A (programmatic API)

**Parameters**:
```typescript
{
  conflictId: string;
  // One of:
  strategy?: 'ours' | 'theirs' | 'union';
  resolution?: 'ours' | 'theirs' | 'union' | string | Uint8Array;  // Strategy or content
  driver?: string;                   // Name of a registered merge driver
}
```

`resolution` is the content of the file, except for the words `'ours'`, `'theirs'` and `'union'`:
these pick the side, exactly as `strategy` does. For a file whose whole content is one of these
words, pass it as bytes: `resolution: new TextEncoder().encode('ours')`. Or write the file with
`jj.write()`, and call `conflicts.markResolved()`. One of these words with another word as
`strategy` throws `INVALID_ARGUMENT`.

`'union'` puts the text of `theirs` after that of `ours`. It throws `INVALID_STRATEGY`, and changes
nothing, when that cannot work: for a file that is not text, when one side deleted the file, and for
a conflict of type `path`. A conflict from `converge()` has no sides, so all three throw that there.

**Returns**: `Promise<{ resolved: boolean }>`

**Example**:
```javascript
// Use strategy
await jj.conflicts.resolve({
  conflictId: 'conflict-123',
  strategy: 'ours'
});

// The same
await jj.conflicts.resolve({
  conflictId: 'conflict-123',
  resolution: 'ours'
});

// Use custom content
await jj.conflicts.resolve({
  conflictId: 'conflict-123',
  resolution: 'manually merged content'
});
```

---

### `jj.conflicts.resolveAll(options)`
Resolve all conflicts, or some of them, with one strategy.

**CLI equivalent**: N/A (programmatic API)

**Parameters**:
```typescript
{
  strategy: 'ours' | 'theirs' | 'union';
  filter?: { path?: string };  // One path, or a pattern: `*` is any text, also with `/`
}
```

**Returns**: `Promise<{ resolved: number; total: number }>`. A conflict that cannot be resolved
stays open, with a warning.

**Example**:
```javascript
// Resolve all conflicts with "ours"
await jj.conflicts.resolveAll({ strategy: 'ours' });

// Resolve some of them with "theirs"
await jj.conflicts.resolveAll({
  strategy: 'theirs',
  filter: { path: 'src/config/*' }
});
```

---

### `jj.resolve()`
**Interactive conflict resolution not supported** in JavaScript environments.

**CLI equivalent**: `jj resolve`

This method throws a helpful error explaining to use the programmatic `jj.conflicts.*` API instead. Interactive conflict resolution requires a terminal and editor, which are not available in JavaScript/browser contexts.

---

## Operation Log

The operation log tracks every mutation to the repository, enabling complete undo/redo.

### `jj.operations.list(options?)`
List operation history.

**CLI equivalent**: `jj operation log`

**Parameters**:
```typescript
{
  limit?: number;        // Maximum operations (default: all)
  offset?: number;       // Skip the newest N, before `limit` counts
}
```

**Returns**: `Promise<Operation[]>`
```typescript
{
  id: string;
  timestamp: string;
  user: {
    name: string;
    email: string;
  };
  description: string;
  parents: string[];
  view: { bookmarks: object; remoteBookmarks: object; heads: string[]; workingCopy: string };
  metadata?: Record<string, any>;
}
```

The newest one is first.

**Example**:
```javascript
// Get last 10 operations
const ops = await jj.operations.list({ limit: 10 });

ops.forEach(op => {
  console.log(`${op.timestamp}: ${op.description}`);
});
```

---

### `jj.operations.show(options)`
Show details of a specific operation.

**CLI equivalent**: `jj operation show`

**Parameters**:
```typescript
{
  operation: string;     // Operation ID
}
```

**Returns**: `Promise<Operation>`

**Example**:
```javascript
const op = await jj.operations.show({
  operation: 'op-abc123'
});
console.log(`Operation: ${op.description}`);
console.log(`By: ${op.user.name} at ${op.timestamp}`);
```

---

### `jj.operations.at(options)`
Look at the repository as it was right after an operation. Nothing changes.

**CLI equivalent**: `jj --at-operation`

**Parameters**:
```typescript
{
  operation: string;     // Operation ID
}
```

**Returns**: `Promise<{ log, status }>`

- `log(options?)` takes the options of `jj.log()`, and gives the changes as they were then. `@`, bookmarks
  and tags in `revset` are those of that time too.
- `status()` gives `{ workingCopy, operation, timestamp, description }`. `workingCopy` is a change ID.

An operation that `operations.abandon()` removed can no longer be taken back. The changes that it made are
not there in earlier operations, but what it did to other changes, to bookmarks and to tags shows up in
them. The same goes for bookmarks and tags that 1.15.0 or earlier changed. Operations that 1.7.0 recorded
can show descriptions that came later.

**Example**:
```javascript
const [, before] = await jj.operations.list(); // the newest one is first
const past = await jj.operations.at({ operation: before.id });
const changes = await past.log({ revset: 'mine()', limit: 5 });
```

---

### `jj.operations.diff(options)`
Compare repository state between two operations.

**CLI equivalent**: `jj operation diff`

**Parameters**:
```typescript
{
  from: string;          // Earlier operation
  to: string;            // Later operation
}
```

**Returns**: `Promise<object>`
```typescript
{
  from: string;
  to: string;
  addedHeads: string[];      // Change IDs
  removedHeads: string[];
  changes: string[];         // Both of these together
  bookmarkChanges: Record<string, { from?: string; to?: string }>;
  bookmarks: string[];       // The names in `bookmarkChanges`
  workingCopyChanged: boolean;
}
```

**Example**:
```javascript
const diff = await jj.operations.diff({
  from: 'op-old',
  to: 'op-new'
});

console.log(`Changes: ${diff.changes.length}`);
console.log(`Bookmarks: ${diff.bookmarks.length}`);
```

---

### `jj.undo()`
Undo the last operation.

**CLI equivalent**: `jj operation undo` / `jj undo`

Takes no options, and throws `INVALID_ARGUMENT` for any: each call undoes one operation, and the next call the one before it.

**Returns**: `Promise<UndoResult>`
```typescript
{
  undoneOperation: { description: string; timestamp: string; user: object };
  restoredState: {
    workingCopy: string;     // Change ID
    heads: string[];
    fileCount: number;
    notRestored?: string[];  // Files that stayed as they are
  };
}
```

**Example**:
```javascript
// Undo last operation
await jj.undo();

// Undo last 3 operations
for (let i = 0; i < 3; i++) await jj.undo();
```

`jj.redo()` takes back the last `undo()`, and the next call the one before it. When another operation came after the `undo()`, it throws `NOTHING_TO_REDO` and changes nothing.

---

### `jj.operations.restore(options)`
Restore repository to a specific operation. Restores the view: changes created after that operation and not reachable from the restored working copy/bookmarks are hidden from `log()` (not deleted).

**CLI equivalent**: `jj operation restore`

**Parameters**:
```typescript
{
  operation: string;     // Operation to restore to
}
```

**Returns**: `Promise<{ restoredTo: string, timestamp: string, description: string, notRestored?: string[] }>`

**Example**:
```javascript
await jj.operations.restore({
  operation: 'op-abc123'
});
```

---

### `jj.operations.revert(options)`
Take back what one operation did, and keep what came after it. This is a new operation, so `undo()` works for it.

- A description, an author, a bookmark or a tag goes back by itself, whatever else later operations did.
- What the operation did to files, parents or whole changes, as `squash()`, `rebase()`, `abandon()` and `new()` do, goes back together. Changes that were made on top since then follow. A change that it created is abandoned.

Throws `CANNOT_REVERT`, and changes nothing, when a later operation changed the same thing again, for the first operation, for `undo()` and `redo()`, for one that changed only files on disk (use `restore()`), and for one that changed workspaces, sparse patterns or Git remotes. `jj` keeps both versions in some of these cases, as a conflict or a divergent change.

**CLI equivalent**: `jj operation revert`

**Parameters**:
```typescript
{
  operation: string;     // Operation to revert
}
```

**Returns**: `Promise<{ reverted: string, description: string, inverseChanges: { bookmarks: object, tags: object } }>`

**Example**:
```javascript
// Revert a specific bad operation
await jj.operations.revert({
  operation: 'op-bad-merge'
});
```

---

### `jj.operations.abandon(options)`
Remove an operation from the log and relink its children.

**CLI equivalent**: `jj operation abandon`

**Parameters**:
```typescript
{
  operation: string;     // Operation to abandon
}
```

**Returns**: `Promise<AbandonResult>`
```typescript
{
  abandoned: string;     // Abandoned operation ID
  description: string;   // Operation description
  relinkedChildren: Array<{
    operationId: string;
    oldParents: string[];
    newParents: string[];
  }>;
  newHead: string | null;
}
```

**Example**:
```javascript
const result = await jj.operations.abandon({
  operation: 'op-unwanted'
});

console.log(`Abandoned: ${result.abandoned}`);
console.log(`Relinked ${result.relinkedChildren.length} children`);
```

---

### `jj.obslog(options?)`
Show the operations in which a change was the working copy or a head, the newest one first.

**CLI equivalent**: `jj obslog`

**Parameters**:
```typescript
{
  changeId?: string;     // The change (default: all operations)
  limit?: number;        // Maximum operations
}
```

**Returns**: `Promise<object[]>`
```typescript
{
  description: string;
  operation: string;
  timestamp: string;
  user: object;
  eventType: string;         // 'modify' when the operation has no other type
}
```

**Example**:
```javascript
const history = await jj.obslog({ changeId: 'abc123' });
history.forEach(event => {
  console.log(`${event.timestamp}: ${event.eventType} - ${event.description}`);
});
```

---

## Statistics and Analytics

### `jj.stats()`
Get repository statistics.

**CLI equivalent**: N/A (extension)

**Returns**: `Promise<RepositoryStats>`
```typescript
{
  changes: {
    total: number;
    active: number;                    // Not abandoned
    abandoned: number;
    merges: number;
    empty: number;
    mine: number;
    byAuthor: Record<string, number>;  // By email, or by name without one
  };
  authors: {
    total: number;
    breakdown: Record<string, number>; // The same as `changes.byAuthor`
  };
  files: {
    total: number;                     // In all changes
    list: string[];
  };
  bookmarks: {
    total: number;
    local: number;
    remote: number;
  };
  operations: {
    total: number;
    latest: string;                    // Its description
  };
  currentUser: { name: string; email: string };
}
```

**Example**:
```javascript
const stats = await jj.stats();
console.log(`Total changes: ${stats.changes.total}`);
console.log(`Total files: ${stats.files.total}`);
console.log(`Bookmarks: ${stats.bookmarks.total}`);
```

---

## Revset Query Language

Revsets are powerful query expressions for selecting changes. All methods that accept a `revset` parameter support these expressions.

### Basic Selectors

| Revset | Description | Example |
|--------|-------------|---------|
| `@` | Working copy | `jj.log({ revset: '@' })` |
| `changeId` | Specific change | `jj.log({ revset: 'abc123' })` |
| `all()` | All changes, also the abandoned ones | `jj.log({ revset: 'all()' })` |

### Filtering Functions

| Revset | Description | Example |
|--------|-------------|---------|
| `author(pattern)` | Changes by author | `author("alice")` |
| `description(pattern)` | Changes matching description | `description("fix")` |
| `empty()` | Changes with the files of their parent, or of the merge of their parents | `empty()` |
| `mine()` | Changes by current user | `mine()` |
| `merge()` | Merge changes | `merge()` |
| `file(pattern)` | Changes that have such a file, also when they did not modify it (unlike in `jj`) | `file("src/**/*.js")` |
| `conflicted()` | Changes with conflicts | `conflicted()` |
| `tracked()` | Changes with tracked files | `tracked()` |
| `untracked()` | Changes with no tracked files | `untracked()` |

### Navigation

| Revset | Description | Example |
|--------|-------------|---------|
| `@-` | Parent of working copy | `jj.show({ change: '@-' })` |
| `@--` | Grandparent | `@--` |
| `@+` | Children of working copy | `@+` |
| `@++` | Grandchildren | `@++` |

### Graph Queries

| Revset | Description | Example |
|--------|-------------|---------|
| `ancestors(set)` | All ancestors | `ancestors(@)` |
| `descendants(set)` | All descendants, without the set itself (unlike in `jj`) | `descendants(main)` |
| `roots(set)` | Changes with no parents in set | `roots(all())` |
| `heads(set)` | Changes with no children in set | `heads(all())` |
| `latest(set, n)` | N most recent changes | `latest(all(), 5)` |
| `reachable(heads)` | All changes reachable from heads | `reachable(heads(all()))` |

### Time-Based

| Revset | Description | Example |
|--------|-------------|---------|
| `last(N)` | Last N changes | `last(10)` |
| `last(Nd)` | Last N days | `last(7d)` |
| `last(Nh)` | Last N hours | `last(24h)` |
| `since(date)` | Changes since date | `since(2025-01-01)` |
| `between(start, end)` | Changes between dates | `between(2025-01-01, 2025-02-01)` |

### Set Operations

| Operator | Description | Example |
|----------|-------------|---------|
| `\|` | Union | `mine() \| author("bob")` |
| `&` | Intersection | `merge() & mine()` |
| `~` | Difference, or with one side all changes but these | `all() ~ empty()`, `~empty()` |

### Ranges

A side can be any revset without `&`, `|` and `~`, or one in parentheses.

| Revset | Description | Example |
|--------|-------------|---------|
| `x..y` | `y` and all below it, without `x` and all below `x` | `main..@` |
| `..y` | `y` and all below it | `..main-` |
| `x..` | All changes, also the abandoned ones, without `x` and all below `x` | `main..` |
| `x::y` | `x`, `y` and all changes on a way from `x` up to `y` | `main::@` |
| `::y` | The same as `..y` | `::@` |
| `x::` | `x` and all above it | `main::` |

### Bookmarks and Tags

| Revset | Description | Example |
|--------|-------------|---------|
| `name` | A tag, a bookmark, or the beginning of a change or commit ID, in this order | `main`, `main-` |
| `"name"` | The same, for a name with characters that have a meaning in a revset | `"a & b"`, `"a & b"-` |
| `bookmarks()` | All bookmarked changes | `bookmarks()` |
| `bookmark(name)` | Specific bookmark | `bookmark("main")` |
| `tags()` | All tagged changes | `tags()` |
| `remote_branches()` | All remote branch targets | `remote_branches()` |
| `remote_branches(pattern)` | Remote branches matching pattern | `remote_branches("origin/*")` |

### Advanced Graph Analytics

| Revset | Description | Example |
|--------|-------------|---------|
| `common_ancestor(a, b)` | Latest common ancestor | `common_ancestor(main, feature)` |
| `range(from..to)` | The same as `from..to` | `range(main..@)` |
| `diverge_point(a, b)` | Where changes diverged | `diverge_point(main, feature)` |
| `connected(set)` | The set, and all changes between its members | `connected(heads(all()) \| root())` |

`connected(a, b)` with two changes is an older form that is not in `jj`: `jj.revset.evaluate()` answers `[true]` when `b` is above `a`. It is deprecated and goes with the next major version. Use `a & ancestors(b)`, which gives `a` or nothing.

### Complex Examples

```javascript
// All my non-empty changes from last week
await jj.log({
  revset: 'mine() & ~empty() & last(7d)'
});

// Changes between main and working copy
await jj.log({
  revset: 'main..@'
});

// All merge conflicts
await jj.log({
  revset: 'merge() & description("conflict")'
});

// Recent changes by multiple authors
await jj.log({
  revset: '(author("alice") | author("bob")) & last(30d)'
});

// Changes that have a JavaScript file in src/
await jj.log({
  revset: 'file("src/**/*.js")'
});

// All changes with conflicts
await jj.log({
  revset: 'conflicted()'
});

// All changes reachable from heads
await jj.log({
  revset: 'reachable(heads(all()))'
});

// Remote branches from specific remote
await jj.log({
  revset: 'remote_branches("origin/*")'
});

// Non-empty changes that are tracked
await jj.log({
  revset: 'tracked() & ~empty()'
});
```

---

## Streaming API (Node.js)

### `jj.readStream(options)`
Read file as a stream.

**Parameters**:
```typescript
{
  path: string;
  changeId?: string;
  encoding?: string;
}
```

**Returns**: `Promise<ReadableStream>`

**Example**:
```javascript
const stream = await jj.readStream({
  path: 'large-file.bin'
});

stream.pipe(destination);
```

---

### `jj.writeStream(options)`
Write file as a stream.

Like `write()`, it records an operation first, with the content that the file has now, so
`undo()` brings that back.

**Parameters**:
```typescript
{
  path: string;
  encoding?: string;
  track?: boolean;       // As for write()
}
```

**Returns**: `Promise<WritableStream>`

**Example**:
```javascript
const stream = await jj.writeStream({
  path: 'output.txt'
});

source.pipe(stream);
```

---

## Event Hooks

A `jj` instance is an `EventTarget`. Listen with `addEventListener()`; details
are on `event.detail`. An operation does not wait for a listener that is `async`.

The option `hooks` of `createJJ()`, with `preCommit` and `postCommit`, is deprecated. It never
did anything, and `createJJ()` warns about it. Listen to `change:updating` and `change:updated`.

`change:updating` is sent for a new description, by `describe()`, `amend()` and `commit()`.
It does not stop `new()`, `metaedit()` or `squash()`.

### Available Events

| Event | Cancelable | `event.detail` includes |
| --- | --- | --- |
| `change:creating` | yes | `changeId`, `parents`, `change`, `message` |
| `change:created` | no | `changeId`, `parents`, `change` |
| `change:updating` | yes | `changeId`, `change`, `message` |
| `change:updated` | no | `changeId`, `change` |
| `change:squashing` | yes | `sourceChangeId`, `destChangeId` |
| `change:squashed` | no | `sourceChangeId`, `destChangeId` |
| `change:abandoning` | yes | `changeId`, `change` |
| `change:abandoned` | no | `changeId`, `change` |
| `change:unabandoning` | yes | `changeId`, `change` |
| `change:unabandoned` | no | `changeId`, `change` |
| `workingcopy:switching` | yes | `fromChangeId`, `toChangeId`, `change` |
| `workingcopy:switched` | no | `fromChangeId`, `toChangeId`, `change` |
| `driver:failed` | no | `path`, `pattern`, `error` |

### Listening

```javascript
// Reject a short description: preventDefault() makes the operation throw
// EVENT_CANCELLED.
jj.addEventListener('change:updating', (event) => {
  const { message } = event.detail;
  if (message !== undefined && message.length < 10) {
    event.preventDefault();
  }
});

jj.addEventListener('change:updated', (event) => {
  console.log(`Updated: ${event.detail.changeId}`);
});
```

---

## Browser Support

isomorphic-jj includes utilities for browser environments (see
[Browser Utilities](#browser-utilities) above for full signatures):
`createBrowserFS()`, `detectCapabilities()`, `requestPersistentStorage()`,
`isPersistentStorage()`, `getStorageQuota()`, and `serviceWorker`.

### Example

```javascript
import { createJJ } from '@johnhenry/isomorphic-jj';
import {
  detectCapabilities,
  requestPersistentStorage,
  createBrowserFS,
} from '@johnhenry/isomorphic-jj/browser';

// Check capabilities
const caps = detectCapabilities();
if (caps.persistentStorage) {
  await requestPersistentStorage();
}

// Create JJ instance with an IndexedDB-backed filesystem
const fs = await createBrowserFS({ name: 'my-repo' });
const jj = await createJJ({ fs, dir: '/repo' });
```

---

## Error Handling

All methods may throw `JJError` with structured error information:

```typescript
class JJError extends Error {
  code: string;          // Error code (e.g., 'INVALID_ARGUMENT')
  context?: any;         // Additional context
  suggestion?: string;   // Helpful suggestion
}
```

### Common Error Codes

- `INVALID_ARGUMENT` - Missing or invalid parameter
- `CHANGE_NOT_FOUND`, `FILE_NOT_FOUND`, `BOOKMARK_EXISTS`
- `STORAGE_READ_FAILED`, `STORAGE_WRITE_FAILED` - Filesystem error, for example a full disk
- `UNSUPPORTED_OPERATION` - Operation not supported in current environment
See [`JJError`](#jjerror) for more.

### Example

```javascript
try {
  await jj.bookmark.create({ name: 'main' });
} catch (error) {
  if (error.code === 'BOOKMARK_EXISTS') {
    console.log(error.suggestion);  // "Use bookmark.move() to move it"
  } else {
    throw error;
  }
}
```

---

## TypeScript Support

isomorphic-jj includes complete TypeScript type definitions:

```typescript
import { JJ, Change, Conflict, Operation } from '@johnhenry/isomorphic-jj';

const jj: JJ = await createJJ({ fs, dir: '/repo' });

const changes: Change[] = await jj.log({ limit: 10 });
const conflicts: Conflict[] = await jj.conflicts.list();
const ops: Operation[] = await jj.operations.list();
```

---

## Version Compatibility

isomorphic-jj provides:

- ✅ **Broad JJ CLI command coverage** - Most commonly-used JJ CLI commands have JavaScript equivalents
- ✅ **Comprehensive revset support** - see [Revset Query Language](#revset-query-language)
- ✅ **Extensively tested** - see [CHANGELOG.md](./CHANGELOG.md) for current test counts and what changed each release
- ✅ **JJ CLI repository compatibility** - Repositories created by isomorphic-jj can be read by the `jj` CLI

---

## Further Reading

- [GitHub Repository](https://github.com/johnhenry/isomorphic-jj)
- [JJ CLI Documentation](https://jj-vcs.github.io/jj/latest/)
- [Migration Guide](./MIGRATION_FROM_ISOMORPHIC_GIT.md)
- [Roadmap](./ROADMAP.md)

