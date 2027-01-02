# Changelog

## 2.7.0 — Unreleased — What was fetched can be merged

### Changed

- **`git.fetch()` without `refs` is about all branches of the remote, as in `jj`.** The result names all of
  them, and not only `HEAD`, and a branch that was deleted on the remote goes from `refs/remotes` too. It
  does not download more than before: 2.6 fetched all branches as well, without saying so.
  Refs there that did not come from a branch stay, such as `origin/pr/7` of a pull request.
  *For the result of 2.6, and to keep deleted branches:* `git.fetch({ remote: 'origin', refs: ['HEAD'] })`
  ([#259](https://github.com/johnhenry/isomorphic-jj/issues/259)).
- `git.fetch()` and `git.import()` move a bookmark that `bookmark.track()` was called for along with its
  remote, unless you moved it too. Before, `track()` only kept a note. It now also makes the local bookmark
  when there is none. Other bookmarks stay where they are. So does one whose branch in Git has a commit that
  was made with Git and that `git.import()` has not seen: the result names it in `diverged`.
- `git.export()` leaves a branch alone that has commits which the remote never had, when `git.fetch()` moved
  its bookmark. So it does with the checked-out branch until `new()` or `rebase()` took the working copy to
  the new commit. It names the branch in `left`, as before for other branches.
- `git.remote.remove()` and `git.remote.rename()` take the `refs/remotes` of that remote along, as Git does.
- `merge()` starts from the nearest common commit in the history in Git. `base` in the result is the ID of a
  commit when that is no change in `log()`.

### Added

- **Remote bookmarks.** After `git.fetch()`, `origin/main` and `main@origin` name what the remote has,
  wherever a method or a revset takes a change. So `new({ parents: ['@', 'origin/main'] })` merges it,
  `rebase({ source: '@', destination: 'origin/main' })` goes on top of it, and `merge()` works too. Before,
  this took a local branch and `git.import()`, and `merge()` threw "No common ancestor found for merge".
  `bookmark.list({ allRemotes: true })` has them, with `remote` and `commitId`. `log()` shows the same changes as before.
- `createJJ({ gitHistory: true })`: `log()`, `show()` and revsets have all commits of the Git history, as in
  `jj`, and not only the newest of each branch. Those that others in Git are built on throw `IMMUTABLE` when
  something would change them. It is off by default, and 3.0 will turn it on.
- `undo()` and `redo()` of `git.fetch()`. They move the refs in Git too, except those that Git moved since:
  `restoredState.leftRefs` names these.

### Fixed

- After `undo()` of `git.import()`, `git.export()` took the commits off their branch that the import had found.
- After `git.export()` moved the checked-out branch to where you moved its bookmark, the Git index stayed
  behind, also after `new()` there, so the next `git commit` took changes back. It follows now, and
  `git.export()` warns when `new()` is needed.
- `git.remote.rename()` checks the new name first. With one that cannot be a name, the old remote was gone.
  It also throws `REMOTE_EXISTS` when there is a remote of that name with the same URL.
- `git.fetch()` goes on when the remote has a branch `a` now in place of `a/b`, or the other way round.
- A bookmark or a remote can have any name that Git allows. One called `__proto__` was lost.
- Git packs a repository in the background after some commands. A method at that moment could throw
  "Could not read packfile", as it found a pack that Git was still making.
- `git.init()`, `git.clone()` and `git.import()` read the index of a Git pack once for a commit, and not
  again for every file in it. In a repository with 50,000 commits and 200 files, `git.init()` took 28
  seconds, and takes one now.

## 2.6.1 — 2027-01-02 — Who waits longest for a repository goes first

### Fixed

- When several processes wait for a repository, the one that waits longest goes first. Chance decided
  that, so one could wait until its `lockTimeout` while others had several turns. This counts from five
  seconds of waiting, and helps most when up to about 16 processes are busy all the time. Nobody leaves a
  free repository to another one for more than a second, and versions before this one do not know the order
  ([#249](https://github.com/johnhenry/isomorphic-jj/issues/249)).
- `lockTimeout` counts the time that looking at the lock takes too. On a slow disk or a busy computer, a
  method waited longer than that.
- The error of `bookmark.create()` for a name that exists names `bookmark.move()`, and not `bookmark.set()`,
  which throws too. README, API.md and the guides no longer describe what the methods do not do.

## 2.6.0 — 2027-01-02 — A killed init(), squash() or abandon() leaves nothing half done

### Deprecated

- **The option `hooks` of `createJJ()`.** The types have `preCommit` and `postCommit`, but these never ran.
  `createJJ()` now warns when it gets them. *What to do:* listen to the events `change:updating`, where
  `event.preventDefault()` stops the change, and `change:updated`. The next major version takes `hooks` out
  of the types ([#235](https://github.com/johnhenry/isomorphic-jj/issues/235)).

### Fixed

- `init()` starts over wherever an earlier one was stopped. Just before its end, it left a repository
  without a first operation, and the next `init()` threw `ALREADY_INITIALIZED`. The first thing that you did
  there could not be undone ([#233](https://github.com/johnhenry/isomorphic-jj/issues/233)).
- The file of the lock does not stay behind when both deleting it and looking at it are denied for a
  moment. The next method waited for up to 30 seconds then
  ([#230](https://github.com/johnhenry/isomorphic-jj/issues/230)).
- `squash()` and `abandon()` change all changes at once. When the process was killed in between, the source
  was abandoned, and the target did not have its files. After an error before they are written, such as in a
  Git commit, everything is as before ([#221](https://github.com/johnhenry/isomorphic-jj/issues/221)).
- When `init()` is killed, it does not leave half of `.git/HEAD`, `.git/config` or `.gitignore`. With half a
  `.git/HEAD`, the next `init()` failed. The next one also keeps what `config.set()` wrote in between.
- The type of `files` in a conflict between a file and a directory is an object of entries by path, as it
  always was at run time. It was `string`.

## 2.5.1 — 2026-12-31 — One undo() takes back one operation, also with several processes

### Fixed

- `git.clone()`, `git.fetch()` and `git.push()` wait for up to five minutes while the server sends nothing.
  In Node.js, they failed with "Request timed out" after five seconds, which is the default of Node.
  Without a connection, they fail after 30 seconds, and the error names the host
  ([#244](https://github.com/johnhenry/isomorphic-jj/issues/244)).
- One `undo()` takes back one operation, also when another process or instance worked on the repository
  in between. It could take back several, as a new operation named an old one as its parent. A log that
  already has such parents is read as if they were right
  ([#238](https://github.com/johnhenry/isomorphic-jj/issues/238)).
- A busy instance lets others at the repository. One that always had another call waiting never released
  the lock, and a second process threw `LOCKED` after its `lockTimeout`. After three seconds, it releases
  the lock now for about 0.2 seconds between two methods
  ([#239](https://github.com/johnhenry/isomorphic-jj/issues/239)).
- `bookmark.delete()`, `tag.set()`, `git.fetch()`, `git.push()` and about 20 other methods can be the first
  call on an instance. They threw `WORKING_COPY_NOT_LOADED`, many of them after they had done their work,
  and `undo()` could not take that back
  ([#245](https://github.com/johnhenry/isomorphic-jj/issues/245)).
- Bookmarks, tags and remotes no longer record an old working copy after another process moved it. A later
  `undo()` or `redo()` then put `@` on another change, whose next command took over the files on disk. A log
  that has such entries already is read as if they were right. If changes are missing from `log()` after an
  `undo()` and `redo()` in 2.5.0 or earlier, or a change has files of another one, call
  `operations.restore()` with the operation before the first `undo()`
  ([#245](https://github.com/johnhenry/isomorphic-jj/issues/245)).

## 2.5.0 — 2026-12-31 — Calls at the same moment keep every change, and the past as it was

### Changed

- **`log()` of `operations.at()` gives the changes as they were then**, with the description, the files and
  the parents of that time, in the order of `log()`. It gave them as they are now, left out some, such as
  imported commits, and had changes that were hidden then. *What to do:* call `show({ change })` for a
  change as it is now ([#231](https://github.com/johnhenry/isomorphic-jj/issues/231)).

### Added

- `log()` of `operations.at()` takes the options of `log()`: `revset`, `limit`, `offset` and `count`. It
  ignored them ([#231](https://github.com/johnhenry/isomorphic-jj/issues/231)).
- `show()` and `show({})` show the working copy, where they threw before, and `changeId` is the same as
  `change`. An object with neither of them but with other names still throws `INVALID_ARGUMENT`, and so do
  `null`, a string, and a `change` and `changeId` that differ.
  `log({ offset })` and `operations.list({ offset })` skip the newest ones, before `limit` counts. API.md
  had all three ([#217](https://github.com/johnhenry/isomorphic-jj/issues/217)).

### Fixed

- **The types say what the methods return.** A test compares them with real results now. What the methods
  return is the same as before, but a type check can fail where it relied on a wrong type
  ([#217](https://github.com/johnhenry/isomorphic-jj/issues/217)):
  - Every timestamp is a string, and was typed `Date`: in `Change`, `Author`, `Operation`, `UndoResult`,
    `file.annotate()` and `operations.restore()`. *What to do:* `new Date(change.timestamp)`.
  - `mtime` of `write()` and `remove()` is a `Date`, and was typed as a number. `type` of `write()` is
    `'text'` or `'binary'`, and `remove()` has none.
  - `Operation.view.heads` is an array, not a `Set`, and `bookmarks` and `remoteBookmarks` are objects, not
    `Map`s. `children` of `show()` are change IDs, not changes. `good` and `bad` of `bisect` are arrays.
  - `Bookmark` had `target` for `changeId`. `RepositoryStats`, `UndoResult`, `Workspace` (`active`) and the
    result of `obslog()` had fields that were never there. `Status.conflicts` are objects, not paths.
    `absorbed` and `wouldAbsorb` are booleans, not arrays. `Bookmark.remote` is `null` for a local one, and
    `changeId` of a workspace can be `null`.
  - `workspace.get()` takes the ID itself, and throws for one that is not there. `operations.at()` gives an
    object with `log()` and `status()` only.
  - Methods that were typed `void` return something: `edit()`, `abandon()`, `unabandon()`, `git.fetch()`,
    `remote.add()`, `remote.fetch()`, `remote.push()`, `workspace.remove()` and those of `bisect`.
  - New in the types: `changeId` of `next()` and `prev()`, `changes` and `bookmarks` of
    `operations.diff()`, `notRestored` of `operations.restore()`, `tags` of `operations.revert()`,
    `preview` of `absorb()`, `base`, `left`, `right` and `dryRun` of `merge()`, `created` of a workspace,
    `files.byExtension` of `stats()`, and `size`, `mode` and `mtime` of `move()`.
- API.md says what the methods take, return and throw
  ([#217](https://github.com/johnhenry/isomorphic-jj/issues/217)).
- **Methods of one instance that are called at the same moment do not lose a change.** With
  `Promise.all([jj.new(), jj.new()])`, for example, a change could be missing afterwards, without an
  error. They run one after the other now, in the order of the calls, and those that only read run
  together. *What to do:* nothing. A method that waits throws `LOCKED` when the one at work gets nothing
  done for `lockTimeout`, 60 seconds unless you set it. That happens when it waits for one that waits.
  Calls at the same moment take about 1.5 times as long when one of them changes something, as they do
  not run in the middle of each other any more. Single calls, and calls that only read, are as fast as before.
  A method that you replace on the instance (`jj.describe = ...`) is not what the other methods call
  ([#227](https://github.com/johnhenry/isomorphic-jj/issues/227)).
- **`init()` takes the lock of the repository too.** When two processes ran `init()` at the same moment,
  the slower one could write over what was committed after the first, without an error. Now one of them
  makes the repository, and the other one waits and throws `ALREADY_INITIALIZED`
  ([#226](https://github.com/johnhenry/isomorphic-jj/issues/226)).

## 2.4.0 — 2026-12-31 — Sparse patterns delete files, a lock, and followHead

### Changed

- **Sparse patterns delete files from disk now, as `jj` does.** `sparse.set()`, `sparse.remove()`, and
  `undo()`, `redo()` and `operations.restore()` of a change of the patterns delete the files that get
  outside the patterns. Up to 2.3.0 they stayed on disk. No content is lost: what you edited is
  recorded in the change first, and a file is deleted only when the change has exactly its content.
  Files that are ignored, or that nothing tracks, stay, and so does every `.gitignore`. Wider patterns,
  `sparse.reset()` or `undo()` bring the files back. *What to do:* before you set patterns, make sure
  that no other program needs the files outside them on disk. Read those with
  `read({ path, changeId })`, or call `sparse.reset()` first ([#78](https://github.com/johnhenry/isomorphic-jj/issues/78)).
- **Resolving a conflict to the side that deleted the file deletes it.** With `strategy: 'ours'` or
  `'theirs'`, `conflicts.resolve()` and `conflicts.resolveAll()` left an empty file on disk and in the
  change. *What to do:* nothing, unless you look for the empty file. `undo()` brings the file back.
  A conflict from `converge()` has no such sides: a `strategy` throws `INVALID_STRATEGY` there now,
  and does not empty the file. Pass its content as `resolution`
  ([#208](https://github.com/johnhenry/isomorphic-jj/issues/208)).
- **`conflicts.resolve({ resolution: 'ours' })` picks that side**, and so do `'theirs'` and `'union'`, as
  API.md said. It wrote the word into the file. *What to do:* for a file whose whole content is one of
  these words, pass it as bytes, `resolution: new TextEncoder().encode('ours')`, or write the file and
  call `conflicts.markResolved()`. A word with another `strategy` throws `INVALID_ARGUMENT` ([#209](https://github.com/johnhenry/isomorphic-jj/issues/209)).
- **`'union'` refuses a conflict where one side deleted the file**, with `INVALID_STRATEGY`. It took the
  other side. In `conflicts.resolveAll()`, such a conflict stays open, with a warning. *What to do:* use
  `'ours'` or `'theirs'` for these ([#209](https://github.com/johnhenry/isomorphic-jj/issues/209)).
- **`empty()` in a revset has the changes that do nothing**, as in `jj`: those with the files of their
  parent, or of the merge of their parents. It had every change that was made here, and `stats()` counted
  the same ones. *What to do:* look at commands that use `empty()` or `~empty()`, as they get other changes
  ([#215](https://github.com/johnhenry/isomorphic-jj/issues/215)).
- `duplicate()` throws `INVALID_ARGUMENT` for a name that it does not know, before it makes anything.

### Added

- A lock for the repository. When two processes, or two instances in one, work on it at the same
  moment, the second one waits, and throws `LOCKED` after a minute
  (`createJJ({ lockTimeout })`). A lock that a killed process left is removed. When the filesystem
  fails for more than five seconds, for example with too many open files, that is `LOCKED` too. Where
  the lock cannot be written, on a full disk, in a read-only repository or when `.jj/repo/lock` belongs
  to another user, methods that change something throw `STORAGE_WRITE_FAILED`. Those that only read go
  on without the lock, and write nothing
  ([#146](https://github.com/johnhenry/isomorphic-jj/issues/146)).
- `createJJ({ followHead: true })`: after a commit made with Git, a switch to another branch or a
  `git reset`, the next command first imports what is new and puts a new change on top of `HEAD`, as
  `jj` does. Off by default, where the methods that make commits throw `GIT_HEAD_MOVED` as before.
  The next major version will turn it on ([#155](https://github.com/johnhenry/isomorphic-jj/issues/155)).

### Fixed

- Data loss: `conflicts.resolve()` and `conflicts.resolveAll()` replaced a file that you had put at
  the path of the conflict by hand, for example where the merge had deleted it, and `undo()` did not
  bring it back. Now it is recorded first, and `undo()` brings it back. A file that is ignored, or
  that nothing tracks with `autoSnapshot: false`, stays, and so does the conflict: `resolve()` throws
  `FILE_RESTORE_FAILED` ([#206](https://github.com/johnhenry/isomorphic-jj/issues/206)).
- `operations.restore()`, `undo()` and `redo()` could stop with `ENOTDIR` after they had changed files,
  when there is a directory now where a file was then, or the other way round, and a file in its place
  had been made by hand ([#207](https://github.com/johnhenry/isomorphic-jj/issues/207)).
- A checkout that stopped halfway could lose the executable bit of files that it had written.
- `duplicate({ changes })` keeps the order of the changes: the copy of a change is on top of the copy
  of its parent, and not on the original. `destination`, which the types had, was ignored. The copies
  go there now, with their files merged as `rebase()` does ([#190](https://github.com/johnhenry/isomorphic-jj/issues/190)).
- When a command stopped halfway, the Git commit of a change could stay without the files of the
  change, and `git.export()` put a branch on it. The next command, or `git.export()`, makes the commit
  now ([#214](https://github.com/johnhenry/isomorphic-jj/issues/214)).
- `prev()` returned the new change as `from`. It is the one that was checked out before
  ([#216](https://github.com/johnhenry/isomorphic-jj/issues/216)).

### Documentation

- The README says that a bare Git repository in the working copy, which was replaced by a file, can
  come back without its empty directories
  ([#132](https://github.com/johnhenry/isomorphic-jj/issues/132)).
- API.md had wrong options for `conflicts.markers()`, and two methods that do
  not exist, `conflicts.get()` and `conflicts.resolveMany()`. The error of `jj.resolve()` named them too
  ([#209](https://github.com/johnhenry/isomorphic-jj/issues/209)).

## 2.3.0 — 2026-12-31 — Undo, sparse patterns and conflicts as in jj

### Changed

These calls behave differently now. After each one is what to do.

- **`redo()` after new work** throws `NOTHING_TO_REDO`, as `jj redo` does. It put back the state from
  before the `undo()`, over the newer work. *What to do:* call `redo()` right after `undo()`. To go back
  to an older state later, use `operations.restore()` ([#122](https://github.com/johnhenry/isomorphic-jj/issues/122)).
- **`operations.revert()`** takes back what the operation did to changes, such as a `describe()`,
  `squash()`, `abandon()` or `rebase()`. It reported success and left them as they were. A bookmark or
  tag operation after one on another bookmark no longer changes that other one too. What it cannot take
  back throws `CANNOT_REVERT` and changes nothing: a later operation changed the same thing, or only
  files on disk changed. *What to do:* catch `CANNOT_REVERT`, and use `undo()` or
  `operations.restore()` then ([#79](https://github.com/johnhenry/isomorphic-jj/issues/79)).
- **`commit()` is one step for `undo()`**: one call takes back the description, the new change and the
  working copy. It took two, and after the first one the change still had the new description.
  *What to do:* where you call `undo()` twice after `commit()`, call it once. The second call would
  undo the operation before it ([#80](https://github.com/johnhenry/isomorphic-jj/issues/80)).
- **`split()` moves bookmarks** and everything else that was on the change to the second part, as `jj`
  does: also the changes above it, and the working copies of other workspaces. They stayed on the first
  part, which had all the files then. *What to do:* to have a bookmark on the first part, call
  `bookmark.set()` after `split()`. `split()` also refuses an option that it does not know with
  `INVALID_ARGUMENT` ([#160](https://github.com/johnhenry/isomorphic-jj/issues/160)).
- **`new()` refuses unknown options** with `INVALID_ARGUMENT`, and changes nothing, unless the place of
  the new change is named. `new({ id })` made a change on top of the working copy. *What to do:* use
  `parents`, `insertAfter` or `insertBefore` for the place ([#169](https://github.com/johnhenry/isomorphic-jj/issues/169)).
- **The revset `x..`** has every visible change that is not `x` or below it, as in `jj`. It had only
  those above `x`. *What to do:* for only those, write `(x::) ~ x` ([#165](https://github.com/johnhenry/isomorphic-jj/issues/165)).
- **Files outside the sparse patterns** cannot be changed by a command. `write()`, `remove()`,
  `moveFile()`, `restore({ paths })`, `merge()` and the methods that resolve a conflict throw
  `FILE_NOT_IN_SPARSE`, and change nothing. *What to do:* call `sparse.add()` with the files in
  `error.context.files` first ([#78](https://github.com/johnhenry/isomorphic-jj/issues/78)).
- **A file in the place of a directory**, or the other way round: `write()`, `writeStream()`,
  `moveFile()` and `remove()` throw `INVALID_PATH` and name what is in the way. They passed on
  `ENOTDIR`, `EISDIR` or `EPERM`, or threw `FILE_SYSTEM_ERROR`. And they left an operation in the log
  that had done nothing, so the next `undo()` did nothing either. *What to do:* where you look for one
  of those codes, look for `INVALID_PATH` ([#128](https://github.com/johnhenry/isomorphic-jj/issues/128)).
- The `message` of a conflict says so when a shallow clone does not have the common commit of the
  branches, and names `git fetch --unshallow`. *What to do:* nothing, unless you compare the text
  ([#157](https://github.com/johnhenry/isomorphic-jj/issues/157)).

### Added

- `restore({ removeExtra: true })`, and `isojj restore --removeExtra`, also remove the files that the
  source does not have, as `jj restore` does. Ignored and untracked files stay, and `undo()` brings the
  removed ones back. Without the option `restore()` keeps them, as before
  ([#165](https://github.com/johnhenry/isomorphic-jj/issues/165)).
- `keptVersions` in the result of `describe()`, `snapshot()`, `status()`, `squash()`, `rebase()`,
  `abandon()` and the other methods that change files below other changes: the changes and files where
  a change above kept its own version, because it had deleted the file, or changed the same lines, or
  the file is not text. The field is only there when that happened, and `conflicts.list()` is as before
  ([#156](https://github.com/johnhenry/isomorphic-jj/issues/156)).

### Fixed

- Data loss: files that Git leaves out of the directory were deleted by the next commit when the
  configuration does not say so in a usual way, for example after
  `git update-index --skip-worktree`. The methods that make commits throw `GIT_SPARSE_CHECKOUT` then,
  with the names in `context.files` ([#126](https://github.com/johnhenry/isomorphic-jj/issues/126)).
- Data loss: with sparse patterns set, the next snapshot took every file outside them for deleted, and
  after `sparse.reset()` old content on disk could become the content of a change. A change keeps its
  files outside the patterns ([#78](https://github.com/johnhenry/isomorphic-jj/issues/78)).
- When a process stopped in the middle of `split()` or `new({ insertBefore })`, a change was left without
  a Git commit, and `git.export()` could write `0000...` into the branch of its bookmark. `git fsck`,
  `git log --all` and `git gc` fail then. `git.export()` makes the missing commits now, and puts a branch
  right that has this value. Commits on top of such a change keep it as their parent
  ([#203](https://github.com/johnhenry/isomorphic-jj/pull/203)).
- `new({ insertAfter, insertBefore })` refuses a loop with `INVALID_OPERATION`: it wrote two changes
  that were each other's ancestor. A parent of the `insertBefore` change that the new one does not
  replace stays a parent, as in `jj`. It was dropped, and the files of the changes above did not
  follow ([#109](https://github.com/johnhenry/isomorphic-jj/issues/109)).
- `split({ paths })` splits: the first part has what the change did to these files and directories,
  and the second has the rest. `paths` had no effect, and both parts had all the files
  ([#160](https://github.com/johnhenry/isomorphic-jj/issues/160)).
- `absorb({ paths })`, `absorb({ changeId })` and `absorb({ destination })` are limited to that.
  They had no effect ([#160](https://github.com/johnhenry/isomorphic-jj/issues/160)).
- `split()` and `duplicate()` record what is on disk first. After `merge()`, or an edit by another
  program, the parts and the copy did not have it. The second part keeps which files are executable
  ([#151](https://github.com/johnhenry/isomorphic-jj/issues/151)).
- `moveFile()` warns, with both names, when an ignored file gets a name that `.gitignore` does not
  have: the next command puts it in the change. This is easy to miss in a moved directory
  ([#149](https://github.com/johnhenry/isomorphic-jj/issues/149)).
- `undo()` warns when it removes a file that nothing tracks, as after a `write()` to an ignored file
  that was edited since then. `redo()` brings it back, as before
  ([#150](https://github.com/johnhenry/isomorphic-jj/issues/150)).
- `git.import()` takes the message, the author, the committer and the dates of a commit, as
  `jj git import` does. It gave the change the description "Imported from Git ref ..." and the
  configured user, and the commit got those when it was made again after `edit()`. Changes that an
  earlier version imported get them from their commit, unless that was made again already
  ([#124](https://github.com/johnhenry/isomorphic-jj/issues/124)).
- A commit that is made again keeps the time zones of its author and committer, when it was imported
  by this version ([#124](https://github.com/johnhenry/isomorphic-jj/issues/124)).
- A repository of 1.15.0 or earlier without Git keeps a file in its changes when a parent has it. Such
  a file was tracked before a `.gitignore` named it, and it was taken out of the changes after that
  ([#148](https://github.com/johnhenry/isomorphic-jj/issues/148)).
- `log()`, `show()` and other methods that only read work in a repository of 1.15.0 or earlier that
  cannot be written. They threw `STORAGE_WRITE_FAILED`
  ([#147](https://github.com/johnhenry/isomorphic-jj/issues/147)).
- `init()` and `git.init()` do not start over when only `graph.json` is missing: they emptied the
  operation log, from which the changes could still be brought back. They throw
  `ALREADY_INITIALIZED`, and `STORAGE_CORRUPT` does not suggest `init()` any more then
  ([#111](https://github.com/johnhenry/isomorphic-jj/issues/111)).
- `git.init()` throws `GIT_OBJECT_MISSING`, with the ID, when the commit at `HEAD` is not in the Git
  repository. It passed on the error of isomorphic-git, and left half a `.jj`
  ([#112](https://github.com/johnhenry/isomorphic-jj/issues/112)).
- `init()` in a second workspace that `jj` made throws `ALREADY_INITIALIZED`, and not `ENOTDIR`
  ([#113](https://github.com/johnhenry/isomorphic-jj/issues/113)).
- In the directory of a second workspace, every method throws `NOT_MAIN_WORKSPACE` and says which
  repository to open. It was `STORAGE_READ_FAILED` with `ENOTDIR`, or on Windows a `STORAGE_CORRUPT`
  that suggested `init()` ([#152](https://github.com/johnhenry/isomorphic-jj/issues/152)).
- A conflict between a file and a directory goes off the list when somebody put the other side there
  by hand, and when its change is abandoned. With `squash()` it goes to the change that gets the
  files; it stayed with the one that was gone
  ([#131](https://github.com/johnhenry/isomorphic-jj/issues/131)).
- `git.export()` and `git.push()` warn about an open conflict between a file and a directory, and name
  the change. There are no markers in the commit that would show it
  ([#129](https://github.com/johnhenry/isomorphic-jj/issues/129)).
- `git.export()` also checks the changes of the checked-out Git branch, with or without a bookmark,
  for old commits with other files and for open conflicts
  ([#120](https://github.com/johnhenry/isomorphic-jj/issues/120)).
- `rebase()`, `squash()`, `new()` with several parents and `revert()` of a file that already has the
  markers of an unresolved conflict go on from the sides of that conflict, as `jj` does. They put
  markers inside markers. A conflict that is gone from all changes this way is gone from
  `conflicts.list()` too ([#123](https://github.com/johnhenry/isomorphic-jj/issues/123)).
- `isojj restore --paths <file>` works. It failed with a `TypeError`.
- `new()`, `edit()`, `undo()`, `redo()` and `operations.restore()` neither write nor delete files outside
  the sparse patterns. The methods of `sparse` record the working copy first, and write the files that
  are inside again as the change has them. One that another program changed meanwhile stays, and is in
  `notRestored` ([#154](https://github.com/johnhenry/isomorphic-jj/issues/154), [#78](https://github.com/johnhenry/isomorphic-jj/issues/78)).
- `undo()` and `operations.restore()` of a change of the sparse patterns leave a file alone that was
  edited on disk while it was outside them, and name it in `notRestored`.
- `merge()` does not track files outside the sparse patterns, and nothing deletes a file there, whatever
  the state file says ([#78](https://github.com/johnhenry/isomorphic-jj/issues/78)).
- Revsets take a range with any expression on its sides, such as `main..@`, `@..main`, `main-..main`
  and `(a | b)..`, the operator `::`, such as `main::`, `::main` and `main::@`, a name in quotes, such as
  `"my name"-`, and `~x` for all changes but `x`, all as in `jj`
  ([#165](https://github.com/johnhenry/isomorphic-jj/issues/165)).
- `git.import()` finds the branches that `git gc` packed, branches with a `/` in the name on Windows,
  and both on a filesystem whose `readdir()` does not know `recursive` ([#192](https://github.com/johnhenry/isomorphic-jj/issues/192)).
- Temporary files that a killed process left under `.jj` are deleted when the repository is opened, once
  they are older than a day ([#89](https://github.com/johnhenry/isomorphic-jj/issues/89)).
- `git.clone()` that fails no longer deletes a `.git` that another program made in the same directory
  while it ran, and leaves no empty directory behind ([#110](https://github.com/johnhenry/isomorphic-jj/issues/110)).
- A file with a name that isomorphic-git does not write, such as `...`, `git~2` or `a\b` on macOS and
  Linux, no longer makes `describe()` and every other commit fail with `GIT_SYNC_FAILED`. It stays on
  disk and out of the change, with a warning, and `status()` has it in `notRecorded`
  ([#153](https://github.com/johnhenry/isomorphic-jj/issues/153)).
- `new()`, `edit()`, `undo()`, `redo()`, `restore()` and `merge()` save the state of the working copy a
  fixed number of times, and no longer once per file, which took minutes with thousands of files
  ([#87](https://github.com/johnhenry/isomorphic-jj/issues/87), [#138](https://github.com/johnhenry/isomorphic-jj/issues/138)).
- `merge()` that is stopped halfway knows the files it wrote, so `undo()` takes them away
  ([#138](https://github.com/johnhenry/isomorphic-jj/issues/138)).
- `background.enableAutoSnapshot()` does not start a snapshot because of what the last one wrote. On
  Windows each one started the next ([#191](https://github.com/johnhenry/isomorphic-jj/issues/191)).
- `undo()` of `operations.restore()` takes away the ignored files that this wrote. They stayed, and a
  file that was in the place of their directory did not come back
  ([#133](https://github.com/johnhenry/isomorphic-jj/issues/133)).

## 2.2.0 — 2026-12-30 — Names that a method does not know

### Changed

- **Some calls that ran now throw `INVALID_ARGUMENT`, and change nothing.** These methods take the
  working copy when no change is named, and a name they did not know looked like that:
  `abandon({ id })` abandoned the working copy. An unknown name throws now, unless every change
  that the method takes is named. The same goes for `squash()`, `restore()`, `describe()`,
  `amend()`, `metaedit()`, `commit()`, `sign()`, `unsign()`, `absorb()`, `bookmark.create()`,
  `bookmark.advance()`, `tag.create()` and `tag.set()`. The error has the name, and what the method
  takes. An unknown name with the value `undefined` throws too.
- `undo()` and `redo()` refuse arguments. `undo({ count })` and `undo({ steps })` had no effect: one
  operation was undone. Call it once for each operation
  ([#80](https://github.com/johnhenry/isomorphic-jj/issues/80)).
- `isojj abandon <id>`, without `--revision`, and the other commands of this kind stop with an error.
  They ignored the ID and took the working copy.

### Fixed

- `squash({ from, into })`, `squash({ to })`, `describe({ change })` and `amend({ change })` take the
  change that is named. They ignored the name and took the working copy. `squash({ message })` sets
  the description, and `commit({ newMessage })`, as the docs had it, is the same as `nextMessage`.
- `undo()`, `redo()` and `operations.restore()` bring back which files are executable. After
  `undo()` of `edit()` a file could have its text back and not that, and the next command recorded
  it so. Operations that older versions recorded do not have it
  ([#167](https://github.com/johnhenry/isomorphic-jj/issues/167)).

## 2.1.1 — 2026-12-30 — Names in revsets

### Fixed

- A revset knows a tag, a bookmark and the beginning of a change or commit ID without a function
  around it, in the order of `jj`: `log({ revset: 'main | @' })`, `main-`, `v1..main`. They threw
  `INVALID_REVSET`. A `-` or `+` inside a name belongs to it
  ([#163](https://github.com/johnhenry/isomorphic-jj/issues/163)).
- `restore({ to })` changes that change, and the ones above it follow. It wrote the files to the
  working copy and answered `to`
  ([#164](https://github.com/johnhenry/isomorphic-jj/issues/164)).
- `diff({ from })` and `diff({ to })` with the ID of the working copy see edits on disk that are
  not recorded yet, and what `write()` wrote. `squash()` of a change into itself does nothing, as
  in `jj`. It marked the change as abandoned and added a line to its description
  ([#164](https://github.com/johnhenry/isomorphic-jj/issues/164)).
- `info/exclude` of the main repository is read in a linked Git worktree too
  ([#159](https://github.com/johnhenry/isomorphic-jj/issues/159)).

## 2.1.0 — 2026-12-30 — Changes by name

### Added

- Methods that take a change take any name for one: `@-`, a bookmark, a tag, the beginning of a
  change or commit ID, or a revset that gives one change. `tag.set()` and `tag.create()` stored
  such a name as text, `tag.create()` tagged the working copy for
  `{ revision }`, and most others threw `INVALID_CHANGE_ID`. A name for several changes, or
  for none, throws. A tag wins over a bookmark with the same name, as in `jj`, now in `merge()`
  too
  ([#142](https://github.com/johnhenry/isomorphic-jj/issues/142)).
- `connected(x)` in a revset gives the changes of `x` and those between them, as in `jj`.
  `connected(a, b)`, which answers true or false, is deprecated
  ([#141](https://github.com/johnhenry/isomorphic-jj/issues/141)).

### Changed

- `new()`, `tag.create()`, `tag.set()` and the `bookmark` methods throw `CHANGE_NOT_FOUND` for a
  change that does not exist. They stored it.

### Fixed

- Types: `jj.new()` and the HTTP clients of isomorphic-git compile. `simplifyParents()`,
  `template`, `branch`, `bisect.skip()`, `background.listOperations()`, `force` of
  `workspace.remove()` and the methods that only throw are declared.
  `background.disableAutoSnapshot()` never existed and is gone
  ([#140](https://github.com/johnhenry/isomorphic-jj/issues/140)).
- `git.clone()` into a directory that has a `.jj` throws before the download and leaves nothing
  there. When only the operation of the calling repository cannot be recorded, the error names
  the clone in `context.left`.
- Windows: `workspace.remove()` never deletes the top of a drive or a share, also with `force`.
- Windows: a link to a directory works when both come back in one step. It was made before the
  directory, and Windows then takes it for a link to a file.
- Windows: `createJJ({ dir: 'C:' })` is the top of the drive.
- README and API.md no longer describe `undo({ steps })` and `split({ paths })`, which have no
  effect.

## 2.0.1 — 2026-12-30 — A clone can be used

### Fixed

- `git.clone()` makes a complete repository: `createJJ()` with its `directory` is enough, and the
  working copy is a new change on top of the commit that is checked out. `log()`, `write()` and
  the others threw `STORAGE_CORRUPT` there, and in 2.0.0 `init()` threw `ALREADY_INITIALIZED`. For
  a clone made by 2.0.0 or an earlier version, call `git.init({ userName, userEmail })` in it once
  ([#144](https://github.com/johnhenry/isomorphic-jj/issues/144)).
- `git.clone()` works from a directory that is not a repository itself. It made the clone, and then
  threw `WORKING_COPY_NOT_LOADED`
  ([#110](https://github.com/johnhenry/isomorphic-jj/issues/110)).
- `init()` without `git` keeps `.jj` out of Git too, with a `.gitignore` in it, and a `.jj` that
  has none gets it with the next change. `git add .` tracked the whole `.jj`, and 2.0.0 then
  refused the repository with `TRACKED_METADATA`. `git rm -r --cached .jj` makes it open again,
  and leaves the files on disk
  ([#145](https://github.com/johnhenry/isomorphic-jj/issues/145)).

## 2.0.0 — 2026-12-30 — Undo keeps every file, Git commits match their changes, and links stay links

Before you upgrade:

- There is no way back to 1.x for a repository with a symbolic link, a binary file or a
  file over 1 MB. Copy its `.jj` first if you may want one.
- `init()` and `git.init()` throw `ALREADY_INITIALIZED` in an existing repository. If
  your program calls one at every start, handle that error.
- A change that you edit or reword gets a new Git commit, and so does every change above
  it. When they were pushed, the next push needs force.
- `isomorphic-git` has to be 1.45.3 or later.
- `createJJ()` refuses a repository when Git tracks its `.jj`, or when `.jj` or something
  in it is a symbolic link.
- A symbolic link to a directory is recorded as a link. The files behind it, which 1.x
  recorded and committed, are not part of the repository any more.
- Ignored files are not part of a change any more. They stay on disk when you check out
  another one, and `write()` of an ignored name needs `track: true` to get into a commit.
- `abandon()` takes the work of the change out of the changes above it, and off the disk when
  the checked-out change is above it. `abandon({ changeId, restoreDescendants: true })` does
  what it did before.
- `new()` with several parents has the files of all of them, and conflicts where they
  differ. It had those of the first one only.
- `git.export()` can leave a branch where it is. Look at `left` in the result, and give
  `force: 'main'` to export that one anyway.
- A string, an array, a number or `null` in the place of the arguments object throws
  `INVALID_ARGUMENT`. `abandon('id')` abandoned the working copy; write
  `abandon({ changeId: 'id' })`.

### Changed

- `abandon()` takes what the change did out of the changes above it too, as `jj` does. They
  kept its files, so its work turned up in the first of them. When the checked-out change
  is above it, files go from the disk as well; what is on disk is recorded first, and
  `undo()` brings everything back. `abandon({ changeId, restoreDescendants: true })` leaves
  the files of the changes above as they are, as before
  ([#116](https://github.com/johnhenry/isomorphic-jj/issues/116)).
- `abandon('id')` throws `INVALID_ARGUMENT`. Methods that can go without arguments took
  anything but an object for none, so this one abandoned the working copy and not the
  change with that ID. The same goes for `describe()`, `squash()`, `new()`, `diff()`,
  `log()` and the others of that kind, and for arrays and numbers. `null` threw a
  `TypeError`, and gives the same error now. `false` and an empty string still count as
  nothing given, so `log(flag && { ... })` works
  ([#72](https://github.com/johnhenry/isomorphic-jj/issues/72)).
- `init()` and `git.init()` throw `ALREADY_INITIALIZED` when there is a `.jj`
  repository already. They replaced its changes and its operation log with empty
  ones. `createJJ()` alone opens a repository. In a directory made by
  `git worktree add`, `git.init()` throws `GIT_WORKTREE_NOT_SUPPORTED`; commits made
  there did not reach the branch. It throws `GIT_FORMAT_NOT_SUPPORTED` for SHA-256
  object IDs and for a reftable, which isomorphic-git cannot read. If your program
  calls `init()` at every start, let it go on after `ALREADY_INITIALIZED`; the README
  has an example
  ([#92](https://github.com/johnhenry/isomorphic-jj/issues/92)).
- `merge()` throws `INVALID_ARGUMENT` when `dest` names a change other than the
  working copy. It always merged into the working copy and ignored `dest`
  ([#68](https://github.com/johnhenry/isomorphic-jj/issues/68)).
- `undo()` throws `CANNOT_UNDO` and changes nothing for an operation it cannot
  revert, where it used to report success: `git.fetch()`, `git.push()`,
  `git.clone()`, `git.export()`, `workspace.remove()`, `operations.abandon()`, the
  operation that created the repository, and operations recorded by 1.15.0 or
  earlier that did not save what they changed (bookmark and tag operations among
  them). `operations.restore()` still goes back past them
  ([#71](https://github.com/johnhenry/isomorphic-jj/issues/71)).
- `undo()` hides the changes that the undone operation created from `log()`,
  described ones too, as `operations.restore()` does. They stay resolvable by
  change ID, and `redo()` shows them again
  ([#71](https://github.com/johnhenry/isomorphic-jj/issues/71)).
- The working copy's large and binary files are copied to
  `.jj/repo/store/files/` when an operation is recorded, one copy per distinct
  content. In `change.fileSnapshot` and in conflict sides, such a file is a
  reference that starts with a NUL character; `read({ path, changeId })` returns
  its content. A symbolic link is a reference too. From the first such file or link
  on, `graph.json` has `"version": 2`, and 1.15.0 and earlier throw
  `STORAGE_VERSION_MISMATCH` for the repository, because they would write the
  reference into the file. **One symbolic link is enough, and there is no way back
  to those versions then.** Their `write()`, `moveFile()` and `remove()` still change
  the file on disk. A repository without links, with only text files of up to 1 MB,
  stays at version 1
  ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- `undo()`, `redo()` and `operations.restore()` throw `CANNOT_UNDO`, list the
  `files`, and change nothing when the content to put back is not there: an
  operation recorded by 1.15.0 or earlier with a file over 1 MB or a binary file,
  or a stored copy that is missing or damaged. `edit()` leaves such files alone and
  returns them as `notRestored`
  ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- Operations throw `STORAGE_WRITE_FAILED`, and leave the files unchanged, when the
  copy of a file cannot be stored, for example on a full disk. `describe()` and
  `commit()` throw `SNAPSHOT_FILE_FAILED` for a file over 2 GiB, which cannot be
  recorded; keep such files outside the repository directory
  ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- `merge()` reports a conflict when an untracked file has the name of a file that
  the source adds with other content, and throws `FILE_RESTORE_FAILED` when it is ignored.
  It replaced the file
  ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- Snapshot keys are validated: a path that is absolute, has a `..` part, or is in
  `.git` or `.jj` is not part of a snapshot. The same goes for names that Windows
  or macOS take for those, such as `git~1` and `.git.`, and on Windows for names
  with a colon. `write()`, `writeStream()`, `moveFile()` and `remove()` throw
  `INVALID_PATH` for them before they change anything. When another program made
  such a file, the snapshot prints a warning and `status()` lists it in
  `notRecorded`
  ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- A symbolic link is recorded and committed as a link, as Git does, also when it
  leads to a directory or to nothing. Links to directories were followed, and the
  files behind them recorded and committed as files of the repository. In a
  repository where that happened, the next snapshot of the working copy records the
  link instead. Earlier changes and commits keep the files: look for them with
  `git log --all -- <link>/`, and for links that lead out of the repository also in
  what you have pushed. When you check out such an earlier change with `edit()`, it
  puts those files in a directory in the place of the link, and does not touch what
  the link leads to; `undo()` brings the link back. A link that you put in the place
  of a tracked directory is recorded in the change you leave, also with
  `autoSnapshot: false`.
- A `.gitignore` that is a symbolic link is not read. Git does not read one either.
- `write()`, `writeStream()`, `moveFile()`, `remove()`, `restore()` and
  `file.chmod()` throw `INVALID_PATH` for a path behind a linked directory, and
  `write()`, `writeStream()` and `file.chmod()` also for a link that leads out of
  the repository. `edit()`, `undo()`, `redo()` and `merge()` do not write or delete
  there. `write()` to a link to a file in the repository still changes that file,
  and `restore()` replaces the link itself.
- `createJJ()`, `init()` and `git.init()` throw `LINKED_METADATA` when `.jj`, or
  something in it, is a symbolic link, and nothing is read or written through one.
  `workspace.add()` throws it for a `.git` or `.jj` that is a link. If you linked
  `.jj` on purpose, for example to another disk, make it a real directory, or move
  the whole repository there and open it by its real path. A `.jj` file, as in a
  workspace, still works.
- They throw `TRACKED_METADATA` when Git tracks `.jj`, and so does an open repository after
  a pull that brings one: the state in it may be made up by someone else. That is also so
  for a repository in a subdirectory of the one that tracks its `.jj`. Take it out of Git
  with `git rm -r --cached .jj` and commit that. Unless the files are your own, delete the
  directory too. When the Git index does not tell, they refuse as well: with
  `GIT_INDEX_DAMAGED` when it cannot be read, and with `TRACKED_METADATA` and a message that
  says so when it is a sparse index that does not list the files of the directory. For that
  one, run `git sparse-checkout reapply --no-sparse-index`.
- `workspace.remove()` throws `NOT_A_WORKSPACE` and deletes nothing, also with
  `force`, when the `.jj` and `.git` files in the directory do not lead to this
  repository, or when the path of the workspace has `..` or a symbolic link of the
  repository in it. That is also so after you moved the repository: delete the directory
  yourself then, and use `workspace.forget()`.
- `git.clone()` throws `CLONE_FAILED`, lists the `files`, and removes the clone when
  the repository has an entry named `.jj` at any depth, or another name that is
  reserved. `jj` refuses it as well.
- The peer dependency `isomorphic-git` has to be 1.45.3 or later. Earlier versions
  write to files outside a repository when they check out certain commits
  (GHSA-9qw7-j9xw-fv9c, GHSA-cw2g-2vwq-88w6, GHSA-6fxm-h49m-4fg3,
  GHSA-pvh8-4vwp-j58p, and a link whose name differs only in case, fixed in 1.45.3).
- When a change gets a new Git commit, its descendants get one too, so that each
  commit has the commit of the parent change as its parent. **Rewording or editing a
  change that you have pushed rewrites its commit and those of all its descendants,
  so the remote rejects the next push unless you force it.** The current Git branch
  follows the working-copy change: `edit()` and then `describe()` of an older change
  move the branch to that change. It used to go to the change described last
  ([#82](https://github.com/johnhenry/isomorphic-jj/issues/82)).
- Operations throw `GIT_INDEX_DAMAGED`, and change nothing, while Git's index file
  cannot be read. A missing one is made again from the current commit
  ([#82](https://github.com/johnhenry/isomorphic-jj/issues/82)).
- The files of a submodule that is checked out, and of any other Git repository in a
  subdirectory, are not recorded, as in Git and `jj`. A submodule stays the
  submodule that the parent commit has
  ([#82](https://github.com/johnhenry/isomorphic-jj/issues/82)).
- The Git index has no influence on commits. What you staged yourself stays staged
  and is not committed. It used to go into the next commit, and every operation
  staged all files on disk again. Files that `.gitignore` names stay out of
  commits unless Git tracks them already, and `node_modules` always does
  ([#82](https://github.com/johnhenry/isomorphic-jj/issues/82)).
- `git.import()` records the files of the commits it imports in the changes, and
  `absorb()` records what it finds on disk as an operation of its own
  ([#82](https://github.com/johnhenry/isomorphic-jj/issues/82)).
- `moveFile()`, `remove()`, `conflicts.resolveAll()` and
  `conflicts.markResolved()` record an operation, so `undo()` reverts them and not
  the operation before. `restore()` records one operation and not one per file
  ([#71](https://github.com/johnhenry/isomorphic-jj/issues/71)).

### Added

- `merge({ source })` accepts a bookmark name or a revset for one change, not only
  a change ID ([#68](https://github.com/johnhenry/isomorphic-jj/issues/68)).

### Fixed

- `squash()` merges a file that both changes edited, as `jj` does, and records a conflict
  when both edited the same lines. It replaced the file with the one of the source, so
  newer work in the target was gone. It returns `conflicts`, as `rebase()` does
  ([#114](https://github.com/johnhenry/isomorphic-jj/issues/114)).
- `new({ parents: [a, b] })` has the files of all parents, as in `jj`. It had those of `a`
  only, so its commit looked as if the merge took back what `b` did. Where the parents
  differ there is a conflict, also when one has a file and the other a directory; `new()`
  returns `conflicts` then. `diff()`, `squash()`, `rebase()`, `restore()` and `absorb()`
  compare a change that has several parents with what these are together
  ([#117](https://github.com/johnhenry/isomorphic-jj/issues/117),
  [#130](https://github.com/johnhenry/isomorphic-jj/issues/130)).
- When a parent of a merge changes, by `edit()`, `squash()`, `abandon()` or another command,
  the merge gets the difference between what its parents are together before and after, as
  in `jj`. What both parents did stays in the merge when only one of them takes it back. A
  conflict between the parents goes when they agree again, and comes when they do not any
  more. That includes lines that both had added, of which one parent now has only a part,
  and a shared line that one of them replaces
  ([#117](https://github.com/johnhenry/isomorphic-jj/issues/117),
  [#130](https://github.com/johnhenry/isomorphic-jj/issues/130)).
- A merge that 1.15.0 or earlier made keeps the files it has, and is compared with its first
  parent as before. It gets no conflict markers when a parent changes: it keeps what both
  parents did, line by line, while one of them still does it. API.md has the details under
  `edit()`
  ([#117](https://github.com/johnhenry/isomorphic-jj/issues/117)).
- When `squash()`, `rebase()` and `abandon()` update the changes above: where such a change
  edited the same lines, added a file with the same name, or edited a file that has a
  conflict now, its own version stays and no conflict is recorded. One that does not edit
  the file with the conflict gets the markers too. `changes` of a conflict names all
  changes with its markers, and `conflicts.resolve()` and `conflicts.resolveAll()` resolve
  it in all of them. `restore()` that puts back the markers of a merge lists the conflict
  again, and `abandon()` takes the conflicts of the change off the list. `git.export()` and
  `git.push()` print a warning for a commit with such markers. For a merge above, see the
  entries before this one
  ([#114](https://github.com/johnhenry/isomorphic-jj/issues/114)).
- `rebase()` puts edits to different lines of a file together. It reported a conflict for
  every file that both sides had edited
  ([#114](https://github.com/johnhenry/isomorphic-jj/issues/114)).
- `new({ parents })` records an untracked file that it writes over, in the change it
  leaves, as `edit()` does
  ([#119](https://github.com/johnhenry/isomorphic-jj/issues/119)).
- `squash()` and `rebase()` carry the new files to the changes above, as `jj` does.
  Those kept the files they had, so their commits looked as if they took the squashed
  or rebased work back
  ([#114](https://github.com/johnhenry/isomorphic-jj/issues/114)).
- Data loss: `squash()`, `rebase()` and `moveChange()` of the working copy took back
  changes that no `describe()` or `commit()` had recorded yet: edited files got their
  old content, and files made with `write()` were deleted. They record the working copy
  first now, `squash()` as an operation of its own. All earlier versions do it. `undo()` as the
  next operation brings the files back, and later on `operations.restore()` to the
  operation before does
  ([#105](https://github.com/johnhenry/isomorphic-jj/issues/105)).
- `squash()` into the change that is checked out writes the files of the source to disk.
  The next `describe()` dropped them from the change
  ([#105](https://github.com/johnhenry/isomorphic-jj/issues/105)).
- `abandon()` of the checked-out change is one operation. It was two, so after one
  `undo()` the abandoned change was checked out, and new work went into it. Where an
  earlier version already recorded the two, it still takes two `undo()`
  ([#80](https://github.com/johnhenry/isomorphic-jj/issues/80)).
- `git.init()` and the methods that make commits throw `GIT_SPARSE_CHECKOUT` when
  `git sparse-checkout` left files out of the directory. The next commit would delete
  those files. Run `git sparse-checkout disable` first. The library's own `sparse.set()`
  is not affected.
- `git.import()` works as the first call after `createJJ()`. It set the bookmarks and
  then threw `WORKING_COPY_NOT_LOADED`
  ([#103](https://github.com/johnhenry/isomorphic-jj/issues/103)).
- A commit that Git made is not taken off its branch any more. After `git commit`,
  `--amend`, `merge`, `rebase` or `pull`, the next `describe()` moved the branch to a
  commit without it, also when it was someone else's. All methods that make commits
  throw `GIT_HEAD_MOVED` then, before they change anything. Call `git.import()`, and
  then `new({ parents: [changeId] })` with the change that has the commit in the error.
  `git.import()` alone is not enough, and `undo()` of that `new()` protects it again.
  An existing repository is protected from its first new commit on. `git.import()` also
  imports the commit of a detached `HEAD`
  ([#103](https://github.com/johnhenry/isomorphic-jj/issues/103)).
- Data loss: `git.init()` and `init()` in a Git repository with commits moved the
  checked-out branch to a new root commit, so the commits before were on no branch.
  The working copy is now a change on top of the checked-out commit, and no branch
  moves. All earlier versions do it. To get the commits back, find the old one with
  `git reflog show <branch>`, or with `git fsck --lost-found` when there is no
  reflog, and make a branch of it: `git branch before-jj <commit>`
  ([#92](https://github.com/johnhenry/isomorphic-jj/issues/92)).
- An `init()` that failed or was stopped halfway can be called again
  ([#92](https://github.com/johnhenry/isomorphic-jj/issues/92)).
- Committed links that lead to a directory or to nothing stay as they are after
  `new()` and `edit()`, and a changed target is recorded
  ([#92](https://github.com/johnhenry/isomorphic-jj/issues/92)).
- `jj` can open a repository that `git.init()` made in a Git repository with commits. It
  failed with "Invalid hash length"
  ([#92](https://github.com/johnhenry/isomorphic-jj/issues/92)).
- A change keeps its Git commit when nothing in it is different. `edit()` of a change
  made from a commit of your own made that commit again
  ([#92](https://github.com/johnhenry/isomorphic-jj/issues/92)).
- An ignored file could get into a Git commit, and on a branch with the next export. All
  earlier versions do it. A change recorded every file on disk, also the ignored ones, and
  what was left out of its commit was worked out again for each commit. When a change took a
  file away, `.gitignore` names it, and you put one with that name there again, for example a
  private `cfg`, the next command committed it. So could `squash()`, `merge()`, `rebase()`,
  `duplicate()` and `restore()` of a change that was made while an ignored file was on disk. A
  change now has only the files that it tracks. One thing is as before, as in Git: a file that
  the change tracks stays tracked, so when you delete it without `remove()`, and put a private
  one there before a command such as `describe()` or `status()` recorded that, it counts as an
  edit. That is also so when `edit()` or `undo()` is stopped halfway, for example by a kill,
  and you put a private file there before the next command; a `status()` in between, before you
  put it there, prevents it. To see whether it happened to you, look at
  `git log --all --stat -- <file>`; a secret that was pushed has to be changed.
- A file that only Git's global exclude file names (`core.excludesFile`, or
  `~/.config/git/ignore`) was committed. It stays out now, as for Git. An exclude file that
  cannot be read gives a warning. All these rules also hold when `createJJ()` is called
  without `git`. On Windows the home directory is found as Git for Windows finds it.
- On Windows, the target of a symbolic link or a junction is recorded with `/`, and without the
  `\\?\` that can be before it, as Git for Windows does. `workspace.remove()` works for a
  workspace on any drive, and a repository can be opened as `\\server\share\...` or
  `\\?\C:\...`.
- An instance that stays open reads the changes and the working-copy state again when another
  instance or process wrote them. It went on with what it had read first, and wrote that back.
  Two processes that write at the same moment are still not kept apart, as there is no lock
  between them: an ignored file can still get into a commit then. See the README.
- **Changed**: ignored files belong to the working copy and not to a change, as in `jj`.
  - `edit()`, `new()` and `prev()` leave them on disk as they are. Before, each change had its
    own copy, and going back to a change brought back the content from then. `undo()` still
    does.
  - `write()` and `writeStream()` of an ignored name that the change does not track write to
    disk only, and `moveFile()` to such a name takes the file out of the change, with a
    warning. `track: true` puts it in the change, as `jj file track --include-ignored` does.
  - `moveFile()` of an ignored file onto a name that the change tracks puts its content in the
    change and in its commit, as writing to that name does. A warning names both files.
  - When a change has a file under the name of your ignored one, yours stays, a warning names
    it, `status()` has it in `notRecorded`, and the change keeps its own version
    ([#135](https://github.com/johnhenry/isomorphic-jj/issues/135)).
  - A command that takes a rule out of `.gitignore`, such as `rebase()` or `restore()`, does not
    put the files it named in the change. A warning names them.
  - A repository of 1.15.0 or earlier is changed once, when it is opened: ignored files that
    are not in the commit of their change are taken out of the change. A warning names those
    that may have been tracked. The content from then is kept apart, in `.jj` only, and is put
    on disk when you check out the change the next time and nothing has the name. This does not
    change the storage version. In a repository without Git no commit tells which files were
    tracked: one that was recorded first, and that `.gitignore` names later, is taken out of
    the changes that have the rule. `write({ path, data, track: true })` keeps it in the change
    that is checked out.

- `merge()`, `squash()`, `restore()` and `converge()` keep a file that the
  other change tracks when the `.gitignore` of the change it comes to names it, as
  `git merge` does. An ignored file that nothing tracks still stays out
  ([#136](https://github.com/johnhenry/isomorphic-jj/issues/136)).
  The copy that `duplicate()` makes has the ignored files that the original tracks
  ([#137](https://github.com/johnhenry/isomorphic-jj/issues/137)).
- `write()`, `writeStream()`, `moveFile()` and `remove()` record the content that they
  replace, also of an ignored file and, with `autoSnapshot: false`, of a file that nothing
  tracks. `undo()` brings it back, and the file is not tracked then. `writeStream()` recorded
  no operation at all, so there was nothing to undo
  ([#139](https://github.com/johnhenry/isomorphic-jj/issues/139)).
- `git.export()` records the working copy first. After `merge()`, `restore()` or
  `write()` without another command, the branch had a commit without their result
  ([#134](https://github.com/johnhenry/isomorphic-jj/issues/134)).
- `parallelize()` gives each change its own work only, as in `jj`. A change kept the files
  of those that were below it. A change above them goes onto all of them and keeps its
  files. Where two of them edited the same lines there is a conflict, and the result has
  `conflicts`. The working copy is recorded first, and brought in line afterwards. Without
  `parent`, changes on top of each other go onto the parent of the lowest one, and a
  `parent` that is one of the changes or on top of one throws `INVALID_ARGUMENT`. In both
  cases a change became its own parent
  ([#94](https://github.com/johnhenry/isomorphic-jj/issues/94)).
- `backout()` and `revert()` take back what one change did and keep the work of later
  ones. The new change had the files from before the reverted one, so everything after it
  was gone in its commit too, and all files when that one was an imported commit. Where a
  later change edited the same lines there is a conflict, and the result has `conflicts`.
  The working copy is recorded first. Large and binary files keep their bytes, and a file
  that the reverted change tracked comes back also when a `.gitignore` names it
  ([#94](https://github.com/johnhenry/isomorphic-jj/issues/94)).
- `git.export()` leaves a branch where it is when the branch got other commits and its
  bookmark was not moved since the last `git.import()` or `git.export()`, as `jj` does. The
  branch that is checked out follows the working copy and its bookmark does not, so
  `git.export()` took the newer commits off it. The result names such branches in `left`,
  and there is a warning when the branch has commits that are not on top of the bookmark.
  A bookmark that you moved is exported as before, and `git.export({ force: 'main' })`
  exports one that you did not. In a repository of 1.15.0 or earlier this starts after
  the first `git.import()` or `git.export()`
  ([#104](https://github.com/johnhenry/isomorphic-jj/issues/104)).
- A change that goes onto the parents of an imported commit keeps the history of the
  branch. Only the newest commit of a branch becomes a change. After `git.import()`,
  `abandon()` or `squash()` of that one made root commits of the changes above it, and
  `new({ insertBefore })` made one too and took all files out of the working copy. The
  commits below it become changes when they are needed
  ([#125](https://github.com/johnhenry/isomorphic-jj/issues/125)).
- `write()`, `writeStream()` and `moveFile()` of a file work where an empty directory is, for
  example the one that the last file was removed from. They failed with `EISDIR`. With
  anything else in it, also an empty `.git` or `.jj`, nothing is removed. `.` as the name is
  refused with `INVALID_PATH`.
- `git.export()` and `git.push()` also report a commit without the latest files of its
  change when the program was stopped before it made the new commit, or when
  `createJJ()` was called without `git`
  ([#82](https://github.com/johnhenry/isomorphic-jj/issues/82)).
- `rebase()` and `moveChange()` throw `INVALID_OPERATION` when the new parent is a
  descendant of the change. They made two changes ancestors of each other
  ([#101](https://github.com/johnhenry/isomorphic-jj/issues/101)).
- `edit()` of the change that is already checked out records the working copy, as
  `jj edit @` does. It removed files that `write()` had written and no command had
  recorded yet, and took back changes to others. A file that was deleted on disk is
  now recorded as deleted, not written again
  ([#86](https://github.com/johnhenry/isomorphic-jj/issues/86)).
- Data loss: `undo()`, `redo()`, `operations.restore()`, `edit()`, `new()`,
  `squash()`, `rebase()` and `workspace.add()` deleted or left out every file over
  1 MB, and every file past 10 MB in total, and rewrote files that are not valid
  UTF-8 with replacement characters. They now restore the exact bytes, symbolic
  links and the executable bit, and never change a file whose content is not
  recorded ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- `merge()`, conflict resolution, `restore()` and `absorb()` had the
  same problem with large and binary files. `undo()` of a `merge()` reverts the
  files it changed ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- An operation is recorded, with the files as they were, before it changes any
  file, and each file is replaced in one step. When it stops halfway, `undo()`
  brings the files back (`redo()` after a stopped `undo()`). Untracked files that
  `write()`, `remove()`, `moveFile()`, `merge()` or `restore()` replace or delete,
  and the ones that `new({ preserveSnapshot: true })` replaces, are recorded too
  ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- `edit()` stopped halfway when a file name contained `..`, as in `a..b`
  ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- `read({ path, changeId })` returns an empty file as empty; `absorb()` no longer
  takes an emptied file for a deleted one
  ([#77](https://github.com/johnhenry/isomorphic-jj/issues/77)).
- `undo()` and `redo()` of bookmark and tag operations, tracking included,
  reported success and changed nothing. The same was true of `metaedit()`,
  `unabandon()`, `split()`, `backout()`, `duplicate()`, `parallelize()`, `sign()`,
  `unsign()`, `absorb()`, `simplifyParents()`, `restore()`, `git.import()`,
  `git.remote.*`, `workspace.add()`/`rename()`/`forget()`/`updateStale()`,
  `sparse.*` and `operations.revert()`. All of them are reverted now
  ([#71](https://github.com/johnhenry/isomorphic-jj/issues/71)).
- `operations.restore()` restores all bookmarks and tags. It dropped every
  bookmark that the target operation had not set itself, and left tags alone
  ([#71](https://github.com/johnhenry/isomorphic-jj/issues/71)).
- `absorb()` compares files with a line diff and not by position. Deleted lines are
  deleted in the change that wrote them, where they became empty lines, and lines
  added or deleted near the top no longer make every later line count as changed.
  Added lines between lines of two changes stay in the working copy, as in `jj`. The
  changes above an updated one keep their own lines in the same way
  ([#83](https://github.com/johnhenry/isomorphic-jj/issues/83)).
- Data loss: `git.clone()` into a directory that already has a Git repository deleted
  its `.git` when the clone failed, for example without a network. It throws
  `CLONE_FAILED` now before it does anything
  ([#99](https://github.com/johnhenry/isomorphic-jj/issues/99)).
- The Git commit of a change holds exactly the files of the change. It was made
  from the files on disk and in the Git index, so a deleted, moved or renamed file
  stayed in later commits, and a commit made for a change that was not checked out
  got the files of the working copy. If you used 1.15.0 or earlier with Git, look
  at the commits you have pushed: a file that you deleted can still be in them.
  `git.export()` and `git.push()` now warn about such commits and return them as
  `mismatched`; `describe({ changeId })` of the oldest one makes it and the later
  ones again. That does not remove anything from a remote
  ([#82](https://github.com/johnhenry/isomorphic-jj/issues/82)).
- `describe()`, `commit()` and `new()` carry an edit in a change to the changes above
  it, as `snapshot()` does. Those kept the old content, so they looked as if they
  took the edit back. An edit in the second parent of a merge reaches the merge too,
  also from `snapshot()` and `edit()`
  ([#93](https://github.com/johnhenry/isomorphic-jj/issues/93)).
- No command gives a change a file and a directory with the same name. When one change
  makes a file or a link out of a directory that another change works in, or the other
  way round, each change keeps its own, and a conflict of type `path` has the other side.
  `rebase()` and `squash()` could leave a change with both, and 1.15.0 reported success
  for it. Such a repository opens now: the directory is kept, the file is in a conflict,
  and a warning says so
  ([#127](https://github.com/johnhenry/isomorphic-jj/issues/127)).
- What is on disk stays when a command would have to put a file or a directory in its
  place and it is ignored, in a nested repository, a pipe or a socket, over 2 GiB or not
  readable. With `autoSnapshot: false`, so does everything that nothing tracks. `edit()`
  and `new()` print a warning then. An ignored file, and with `autoSnapshot: false` one that
  nothing tracks, stays out of the change; for the others the next command records what is on
  disk under the names in the warning, or the change without them, so call `undo()` first to
  keep that out. `merge()` and `restore()` throw
  `FILE_RESTORE_FAILED` and change nothing. An ignored file that nothing tracked was
  replaced, and recorded in the change that was left
  ([#127](https://github.com/johnhenry/isomorphic-jj/issues/127)).
- A file that only its owner may read keeps its permissions when it is brought back
  ([#127](https://github.com/johnhenry/isomorphic-jj/issues/127)).
- `edit()`, `new()`, `abandon()`, `undo()`, `redo()`, `restore()` and
  `operations.restore()` can replace a directory by a file and a file by a directory.
  They threw `EISDIR` or `ENOTDIR`, some of them halfway. What is in the way is recorded
  completely and then replaced, or nothing there is touched. A warning names files that
  nothing tracked, and `undo()` brings them back, also after a `redo()` that replaced
  them. `status()` works after a directory was replaced by a file
  ([#88](https://github.com/johnhenry/isomorphic-jj/issues/88),
  [#127](https://github.com/johnhenry/isomorphic-jj/issues/127)).
- `duplicate()` of a change that has its files only in its Git commit, as older versions
  imported them, gave the copy the files of the parent. `describe()` of the working copy
  by its change ID records deleted files, and one that throws `SNAPSHOT_FILE_FAILED` no
  longer changes the description
  ([#82](https://github.com/johnhenry/isomorphic-jj/issues/82)).
- Types: Node's `fs` is accepted as the `fs` option
  ([#68](https://github.com/johnhenry/isomorphic-jj/issues/68)).
- `simplifyParents()` removed every parent of a change with more than one. It
  removes only parents that are ancestors of another parent, and keeps one of a
  parent that is listed twice. `new({ parents })` no longer records a parent twice
  ([#76](https://github.com/johnhenry/isomorphic-jj/issues/76)).
- The README's JavaScript examples run as written, and the tests now run them
  ([#68](https://github.com/johnhenry/isomorphic-jj/issues/68)).

## 1.15.0 — 2026-12-25 — CLI and `abandon()` act on the change you name

### Changed

- The raw components on the instance (`graph`, `workingCopy`, `oplog`,
  `bookmarks`, `workspaces`, `userConfig`, `revset`, `conflictModel`, `backend`,
  `backgroundOps`) are documented as internal: `@internal` in `types.d.ts`, not
  covered by semver. Nothing changes at runtime
  ([#51](https://github.com/johnhenry/isomorphic-jj/issues/51)).
- `protobufjs` range raised to `^7.6.6`, which fixes GHSA-vr58-973w-rrxh and
  GHSA-85hq-9rm8-3w8q
  ([#61](https://github.com/johnhenry/isomorphic-jj/issues/61)).
- Development only: linting moved from eslint 8 to 10 with a flat config
  (`eslint.config.js`), enforcing the same rules as before
  ([#65](https://github.com/johnhenry/isomorphic-jj/issues/65)).

### Deprecated

- Types: `JJ.gitBackend`. The instance never had that property; it is `backend`,
  which is now declared, as is `conflictModel`.

### Fixed

- `isojj` did nothing when run through `npx` or an npm `bin` symlink.
- CLI: `bookmark.set --to`, `edit --revision`, `diff --revision` and
  `tag.set --changeId @` now do what the help text says; `@`, `@-`, ... are
  accepted by those commands, `abandon` and the `bookmark.*` commands.
- `abandon({ revision })` (and `{ change }`) abandoned the working-copy change
  instead of the one named. `tag.set({ changeId: '@' })` stored the string `@`.
- `status()` and `diff()` did not report files written with `write()`.
- `createJJ()` ignored `corsProxy`, `author` and `onProgress`. **Behavior
  change:** git clone/fetch/push now go through `corsProxy` when it is set.
- `git.clone()` failures are now `JJError`s (`NETWORK_ERROR` or
  `CLONE_FAILED`), with the underlying error in `context.originalError`.
- `workspace.remove()` refused to remove an untouched workspace without
  `force`.
- Revsets: `descendants()`, `range()`, `common_ancestor()`, `diverge_point()`
  and `connected()` accept revset expressions, not only 32-character IDs.
- Revsets: `last(7d)`, `last(24h)`, `since()` and `between()` found no change made
  through the API, and `last(N)` did not return the newest ones.
- `detectCapabilities()` reported Web Workers as Node without IndexedDB.
- Types: `types.d.ts` compiles with `skipLibCheck: false`; merge drivers,
  `metaedit`, `conflicts.*`, `config.load`, `tag.track`/`untrack` and event
  methods are declared; `log()` returns `Change[]`. The browser declarations no
  longer list `serviceWorker.getRegistration`/`postMessage`/`onMessage`, which
  never existed.
- Docs: on-disk layout, event names, `diff()` result shape, workspace
  parameters, the event-gate example, and `git.init()` on an existing
  repository.

## 1.14.1 — 2026-10-14 — createBrowserFS works in Web Workers

Fixes [#58](https://github.com/johnhenry/isomorphic-jj/issues/58).

### Fixed

- **`createBrowserFS()` threw in a Web Worker even when `opts.fs` was supplied.**
  It required `window`, which workers lack. A supplied `opts.fs` is now used
  directly with no environment check; the default LightningFS path checks for
  `indexedDB` (present in windows and workers) instead of `window`, and the
  error when neither is available now says so and points at `opts.fs`.

## 1.14.0 — 2026-10-09 — describe()/metaedit() honor changeId; operations.restore() restores the view

Fixes [#55](https://github.com/johnhenry/isomorphic-jj/issues/55) and
[#56](https://github.com/johnhenry/isomorphic-jj/issues/56). Both change
observable behavior, hence a minor bump.

### Fixed

- **`describe()` and `metaedit()` ignored `changeId`.** Both only read the
  older `revision` option (`metaedit` also `change`), so
  `describe({ changeId, message })` silently rewrote the working-copy change
  instead of the named one -- the documented option (API.md) did nothing and
  `DescribeArgs` in `types.d.ts` didn't list it. Both now accept `changeId`
  (alongside `revision`), rewrite exactly that change, leave the working
  copy's description alone, and keep change IDs stable. `DescribeArgs` gains
  `changeId` and `revision`. Regression tests:
  `tests/integration/describe-change-id.test.js`.
- **`operations.restore()` left changes created after the target operation
  visible.** The restore operation recorded the right view (heads, working
  copy), but the revset layer only hid orphaned changes that were empty and
  undescribed, so a described change stayed in `log()`, `heads(all())` and
  `visible_heads()`. As in jj, restoring now restores the *view*: every
  change created after the target operation and unreachable from the
  restored working copy, bookmarks and tags is hidden (not deleted -- it
  stays in the graph and resolvable by change ID). The hidden set is stored
  in the operation's `view.hiddenChanges`, so it persists across later
  operations, `undo()`/`redo()` of the restore bring the changes back, and
  they reappear if the working copy/bookmarks make them reachable again
  (e.g. `edit({ changeId })`). **Behavior change:** `log()` after a restore
  no longer lists such changes. Regression tests:
  `tests/integration/op-restore-view.test.js`.

## 1.13.0 — 2026-10-05 — Write-path fixes: converge on a fresh instance, new files lost on edit(), rebase content

Fixed in [PR #52](https://github.com/johnhenry/isomorphic-jj/pull/52).

Three bugs found while wiring a consumer (JJHub's isomorphic jj engine)
to write through this library, constructing one fresh `createJJ()`
instance per call so no read is ever served from a stale cache. Two of
them change observable behavior, hence a minor bump.

### Fixed

- **`converge()` threw `WORKING_COPY_NOT_LOADED` on a fresh instance.**
  Both outcomes record the working copy in their operation, but
  `converge()` loaded only the graph and user config — so it only worked
  after some earlier call on the same instance had loaded the working
  copy. It now loads it itself. Regression tests: "on a fresh instance"
  in `tests/integration/converge.test.js`.
- **A new file `write()` created was deleted by the next `edit()` away.**
  `write()` tracks a file without recording it in the working-copy
  change (the next command commits it, as in jj), but `edit()` first
  deleted every tracked file missing from the change being left, as
  cross-branch "pollution" from an earlier checkout. Since issue #30 every
  switch fully syncs the working directory to its target, so nothing
  leaks that way any more; what the cleanup actually removed was every new
  file — top-level or nested — written into that change. Edits to files
  already recorded survived, which made it look path-dependent. `edit()`
  now commits every tracked file into the change it leaves, like
  `new()`/`describe()`. **Behavior change:** a tracked file on disk is
  now always the checked-out change's content when `edit()` leaves it;
  code that removed a file from a change by editing the graph alone (not
  `remove()`) must now remove it from disk too —
  `tests/integration/issue-43-restore-reliability.test.js`'s
  descendant-deletion test did exactly that and now uses `remove()`.
  Regression tests: "write() then edit() away" in
  `tests/integration/file-operations.test.js`.
- **`moveChange()`/`rebase()` kept the change's own tree verbatim.** The
  three-way conflict check from issue #31 ran, but the rebased content
  was never derived from it: the change kept every file only its OLD
  parent had and never picked up what only the NEW parent changed. Its
  content is now jj's rebase, path by path — the new parent's value
  wherever the change didn't touch a path relative to its old parent,
  the change's own value wherever it did (a path both sides changed
  differently is the conflict #31 already reports, with markers). When
  the moved change is checked out, its files on disk are synced to the
  result. **Behavior change:** a rebased change's `fileSnapshot` now
  differs from before for any path its old and new parents disagree on.
  Regression tests: "content of the rebased change" in
  `tests/integration/rebase-conflict-detection.test.js`.

### Not changed

- `moveChange()` still re-derives only the moved change's own content,
  not that of its descendants (they follow it structurally, by parent
  change id, but keep their trees) — see the README's status section.
- Conflict detection still compares whole files, not lines: two sides
  changing different lines of one file is a conflict.

### Testing

1882 tests passing, 0 skipped; lint, format:check, typecheck, and all 12
`examples/*.mjs` green; coverage 97.39% statements / 90.13% branches
(gate 90%). Each new regression test fails against 1.12.1's source.

## 1.12.1 — 2026-09-27 — Conflict type shape + README status refresh

A cross-library documentation/typing audit flagged four things to verify
against current code; two turned out already fixed (`converge()`'s JSDoc
already documents N-way behavior as of #32/#35's 0.4.0 follow-up), one is
tracked as a design question instead of guessed at (see the "public,
untyped internal components" issue on `jj.graph` and its siblings), and
this release covers the two that were genuinely stale.

### Fixed

- **`Conflict`/`ConflictType` in `src/types.d.ts` didn't match the shape
  `ConflictModel` actually constructs.** `sides` was typed as `TreeRef[]`
  (an array of tree hashes); every real `Conflict` object has `sides` as
  an *object* — `{ left, right }`, `{ base, left, right }`, or (for
  `converge()`'s N-way case, `ConflictModel.createNWayConflict()`)
  `{ base, versions }` where `versions` is
  `Array<{ commitId, content }>`. The interface was also missing
  `message`, `timestamp`, and the optional `driverFailed`/`driverError`
  fields that `_createConflict()` actually sets, and `ConflictType` was
  missing the `'path'` and `'driver-conflict'` values `ConflictModel`
  uses. Added a `ConflictSides` type covering both the two-way and N-way
  shapes and corrected `Conflict` to match reality. Type-only change (the
  `.d.ts` file has no runtime code), so nothing about the library's actual
  behavior changes — this only fixes what TypeScript consumers see.
- **README's "Project Status" section was frozen at the pre-`@johnhenry`
  rename numbering.** It read "Current Version: 0.3.0" (actual:
  1.12.0), cited "1823 tests" (actual: 1874), and its roadmap stopped at
  0.3.0 with no mention of 0.4.0's N-way `converge()` (#32/#35), the
  1.9.0 scoped/unscoped version-lineage merge (#36), or the 1.9.1–1.12.0
  operation-log reliability pass (#37–#39, #41, #43, #45, #48). Also
  corrected the provenance note's "reached v1.7.0 before the rename" to
  the CHANGELOG's own recorded **v1.8.0** ceiling (see the 1.9.0 entry
  below), and clarified that "Not yet 1.0" refers to API stability, not
  the version number (which is already past 1.0 purely because merging
  the two lineages forced it above the unscoped side's prior ceiling).
  The Node 26 / `engines.node` note was checked too and was already
  accurate — no change needed there.

### Testing

1874 tests passing, 0 skipped; lint (0 errors), format:check, typecheck,
and all 12 `examples/*.mjs` green; coverage 97.39% statements / 90.11%
branches / 99.08% functions / 97.63% lines (branch gate is 90%).

## 1.12.0 — 2026-09-27 — op-recording gaps left by #43/#45's fixes (#48)

Follow-up to #43/#45 (below). Walking every op backward then forward now
lands correctly in 49 of 60 restores (up from before); the 11 misses were
five distinct gaps, all in the operation-recording machinery those fixes
introduced or depend on, plus one pre-existing bug in `operations.list()`
discovered while writing regression tests for the others.

### Fixed

- **The descendant rebase performed by `edit()`/`snapshot()`/
  `autoSnapshotWorkingCopy()` was never itself recorded in the operation
  (R1).** `_rebuildDescendants()` mutates every rebased descendant via
  `graph.updateChange()`, but had no way to hand its callers each
  descendant's pre-rebase state — so `undo()`/`operations.restore()` had
  nothing to reverse the rebase with, even though the ANCESTOR's own
  content change was (already) correctly captured. Added an optional 4th
  parameter, `outChangeSnapshot`, populated with `{[descendantId]:
  fullRecordBeforeRebuild}` for every descendant actually mutated; all
  three call sites now pass their own `changeSnapshot` object through so
  it lands in the same operation record.
- **Restoring to a `conflicts.resolve()` (or `merge()`/`converge()`/
  `moveChange()`) op could restore the resolved file but leave the
  change's conflict state unresolved (R2).** `computeGraphReversal()`
  recovers "conflict state right after `landingOp`" by scanning for a
  LATER op's own "before" snapshot — which only exists if some later op
  also touches conflicts. Conflict resolution is usually a one-off event
  with nothing later re-touching the `ConflictModel` at all, so landing
  exactly on it found no candidate and silently left whatever conflict
  state already happened to be live untouched (file content usually
  recovered correctly anyway, by coincidence — some unrelated later op
  touching the same file's `changeSnapshot`). `conflicts.resolve()`,
  `merge()`, `converge()` (unresolved case), and `moveChange()` now also
  record `conflictsSnapshotAfter` — the result of the mutation THEY
  performed — and `computeGraphReversal()` falls back to it when nothing
  later reveals the answer.
- **A file changed directly on disk and picked up by
  `autoSnapshotWorkingCopy()` (not the explicit `snapshot()` API) had no
  "before" copy recorded anywhere (R3) — described as "silent
  re-snapshot" when it also rebases descendants.** `autoSnapshotWorkingCopy()`
  — the implicit reconciliation `status()`/`read()`/`describe()`/etc.
  trigger on every call — mutated the graph (and rebased descendants) with
  no operation recorded at all. A later `undo()`/`operations.restore()`
  had nothing to reverse it with, and since the same function runs again
  on every subsequent call with no drift left to detect, a real,
  one-time content change looked exactly like it had simply never
  happened. Now records a real operation (mirroring the explicit
  `snapshot()` API, `description: 'auto-snapshot working copy'`) whenever
  it actually refreshes content — gated on the same `added`/`modified`/
  `deleted` check it already uses, so a no-op call still records nothing.
- **After `edit()` moves `@` to an older change, `log()` could hide a real,
  undescribed tip with real work in it, and `edit()` recorded only its own
  target in `view.heads`.** `_computeHiddenOrphans`'s `autoCreated ||`
  branch (needed for two undo-artifact cases — see its doc comment) has no
  way to distinguish "a synthetic scaffolding change that's still
  discardable" from "a real, live tip the user simply isn't checked out on
  right now" once the FLAG is set once at creation and never cleared.
  `edit()` recording only its own target in `view.heads` (correct back
  when `edit()` was a pure checkout, wrong now that it also commits the
  change being left) meant this package's own "explicit, maintained set of
  live heads" proxy never saw the other, real tip at all. Fixed two ways:
  `edit()`'s recorded `view.heads` now uses `computeCurrentHeads()` (every
  non-abandoned change with no non-abandoned children) instead of
  `[args.changeId]`; and `RevsetEngine` now takes the operation log as a
  constructor param and `_computeHiddenOrphans` adds the latest op's
  `view.heads` to its `trackedHeads` signal, alongside the working-copy
  pointer and every bookmark/tag target — the "explicit, maintained set of
  heads" this package's own doc comment already said real jj's View keeps,
  now actually wired through.
- **`operations.list()` reversed its own internal array in place instead
  of a copy, silently scrambling operation order on the SECOND call within
  a session.** `oplog.list()` returns its live internal array by
  reference (by design — `computeGraphReversal()` and others need the
  real, oldest-first list); `operations.list()`'s own `.reverse()` (to
  present newest-first) mutated that same array as a side effect. Calling
  it twice — a completely reasonable thing to do (list history, do
  something, list history again) — un-reversed it back to oldest-first,
  and anything recorded via `oplog.recordOperation()` in between landed
  appended to what was, at that moment, the WRONG end. Found while writing
  a regression test for the fixes above (two `operations.list()` calls
  around one `autoSnapshotWorkingCopy()`), not from the issue's own repro
  — but real and, in principle, capable of corrupting `undo()`/`redo()`/
  `operations.restore()` for any caller that also calls
  `jj.operations.list()` earlier in the same session. Fixed by copying
  before reversing.

  See `tests/integration/issue-43-restore-reliability.test.js`'s new
  "issue #48" suites (8 new tests across all five gaps above) and
  `tests/unit/core/revset-branches-coverage.test.js`'s new oplog-signal
  suite (2 tests) for the hidden-tips fix specifically. All verified with
  a negative control: reverting just the source changes fails exactly
  these new tests while every pre-existing test still passes, confirming
  they exercise real behavior rather than being tautological.

## 1.11.0 — 2026-09-26 — edit() of an older change rebases its descendants (#45)

Part 5 of #43 (parts 1-4 shipped in 1.10.0 / #44), previously punted because
an initial attempt broke `tests/integration/absorb.test.js`'s "should work
after edit()" test.

### Fixed

- **`snapshot()` and `autoSnapshotWorkingCopy()` now propagate an edited
  non-leaf change's new content onto its descendants (#45).** `edit()`
  itself never touches content — it's a pure checkout (moves `@`, syncs disk
  to the target's existing `fileSnapshot`). The actual moment a change's
  *committed* content changes is inside the public `snapshot()` and the
  internal `autoSnapshotWorkingCopy()`, which reconcile on-disk state into
  the CURRENT working-copy change's `fileSnapshot`. If you `edit()`'d into a
  change that already had descendants and then modified a file, both
  functions updated only that change's own `fileSnapshot` and never
  propagated the update, so the descendants stayed permanently stale unless
  you happened to `edit()` directly into one of them (which just re-synced
  disk FROM its own still-stale snapshot — no help). Both now check for
  descendants (`_findDescendants`) after committing the new content and, if
  any exist, rebase them onto it (`_rebuildDescendants`) — matching real
  jj's automatic rebase-on-edit. `edit()` was correctly left untouched: it
  never mutates content on the way IN, so it was never the right hook point.
- **Un-deprecated `_rebuildDescendants()` and fixed a real-content-vs-
  synthetic-edit ordering bug in it (#45).** This line-level, three-way-
  merge-style rebase helper had been marked `@deprecated` with zero callers
  (`absorb()` uses a different function, `_rebuildDescendantsWithStates`) —
  reused here instead of writing a second rebase implementation. Its first
  pass builds "the original parent state" for every change by reading the
  parent's CURRENT `fileSnapshot` live from the graph. Called (as it must
  be) *after* the ancestor's own `graph.updateChange()` has already written
  its new content, that live read captures the NEW content as if it were
  the pre-edit baseline for the ancestor's DIRECT children — every line of
  a stale descendant then looks like the descendant's own deliberate edit
  (stale != "original"), so the old content gets preserved verbatim: a
  silent no-op that reproduces the exact bug rather than fixing it. Added an
  optional third parameter, `originalAncestorSnapshot`, that callers supply
  with the ancestor's pre-mutation snapshot; the first pass uses it in place
  of the live read specifically for the ancestor's direct children. Deeper
  descendants are unaffected (their own immediate parent hasn't been mutated
  yet when the function reads it, so the live read is correct for them).
- **`edit()`'s OWN inline content-commit — a third site the first pass
  missed — now propagates too (#45).** There are three places a checked-out
  change's content actually gets committed, not two: alongside the public
  `snapshot()` and the internal `autoSnapshotWorkingCopy()` above, `edit()`
  has its own separate inline step that snapshots disk for the change being
  switched AWAY FROM and commits it via `graph.updateChange()` directly —
  entirely bypassing both other functions. The first pass explicitly left
  `edit()` untouched, on the theory (recorded in this same entry, in an
  earlier draft) that this site was pure checkout bookkeeping unrelated to
  content commits, and that `tests/integration/absorb.test.js`'s "should
  work after edit()" would therefore keep passing unmodified. Both halves of
  that theory were wrong: this inline step *is* a real content commit (it's
  literally how `write()`-then-`edit()`-away ever reaches the graph at all,
  since `write()` itself only touches disk), and it needed the exact same
  descendant-propagation treatment as the other two sites. Once added, the
  `absorb.test.js` collision the very first attempt at #45 hit *did*
  materialize here — confirming this was the actual site that original
  attempt (and this issue's own motivating repro: "edit an ancestor, modify
  it, edit back") was about all along.
- **Fixed the `absorb.test.js` fixture, not the feature.** Traced exactly
  why: "should work after edit()" wrote `file.txt` on `change1`, edited away
  to `change2`, then called `absorb()` expecting it to fold `change2`'s
  (stale) content back into `change1`. That "diff" only existed because
  `change2` hadn't picked up `change1`'s edit — precisely the bug being
  fixed. Once fixed, `change2` correctly matches `change1` the moment you
  edit away, the manufactured diff disappears, and `absorb()` correctly
  finds nothing to do. Updated the fixture to make a genuine *new* edit at
  `change2` after returning to it, so `absorb()` has a real, bug-independent
  diff to fold — preserving the test's actual intent ("absorb still works
  normally in a session where an ancestor was edited earlier") without
  depending on the bug.
- **Fixed a second, pre-existing bug in `_rebuildDescendants()` that this
  same follow-up surfaced: file deletions were resurrected as empty
  strings.** The function had no way to represent "this file doesn't exist"
  separately from "empty content" — every file was coerced with `|| ''`
  before diffing. A descendant that deliberately deleted a file the parent
  still has (e.g. `backout()`'s reversal change, which legitimately has no
  `fileSnapshot` entry at all for a removed file) got that file rebuilt as
  `''` instead of staying deleted, breaking
  `tests/integration/backout.test.js`'s two file-addition-reversal tests.
  This was always latent — `_rebuildDescendants()` had zero callers at all
  before this issue gave it a real one, so the bug was never exercised.
  Fixed by tracking each file's existence (`hasOwnProperty`, not `||`) on
  all three sides (descendant, original parent, updated parent) and
  handling "descendant deleted it," "descendant added it fresh," and "both
  sides have real content" as distinct cases, rather than collapsing all of
  them into one string-diff.

### Testing

New file `tests/integration/issue-43-restore-reliability.test.js`, describe
block "issue #45": edit into a non-leaf change, modify a file, and confirm
the descendant picks up the edit (a) via an explicit `jj.snapshot()` call,
(b) via `autoSnapshotWorkingCopy()` triggered by `jj.status()` after an
out-of-band disk write (a same-size `jj.write()` wouldn't reach this path —
`write()` immediately updates the tracked mtime/size itself, so the
disk-walk would see nothing "modified"), and (c) via `edit()`-away alone
with no explicit `snapshot()`/`status()` call in between — all three checked
via `jj.show()`. A fourth test confirms a leaf change (no descendants) still
works, exercising the other side of the `descendants.length > 0` branch. A
fifth test constructs a descendant that deliberately deleted a file and
confirms rebuilding it preserves that deletion instead of resurrecting an
empty string. Negative controls: with the `src/api/repository.js` changes
reverted, the propagation tests fail with stale pre-edit content, the
deletion test fails with a resurrected `''`, and the leaf-change test still
passes; reapplying the fix makes all five pass, and
`tests/integration/backout.test.js`'s two previously-broken tests pass
again too. 1864 tests passing; lint (0 errors), format:check, typecheck,
and build all green; all 12 `examples/*.mjs` run clean; branch coverage
90.06% (gate: 90%).

## 1.10.0 — 2026-09-26 — operations.restore() reliability (#43)

A substantial follow-up to 1.9.1/1.9.2's undo/restore work (#37/#38/#39/#41):
five distinct gaps that all fed the same root symptom — `operations.restore()`
(and `undo()`/`redo()`) not reliably reproducing the repository state at an
arbitrary past operation. Grouped into one minor release because all five
touch the same reversal machinery (`computeGraphReversal()`/
`applyGraphReversal()`, the `all()` revset's orphan filter, and the conflict
model), and because two of the fixes are real behavioral changes (`log()`'s
default visibility, and what `rebase()` actually writes into a conflicted
file) rather than pure bugfixes.

### Fixed

- **`write()` and `snapshot()` now record their own operation (#43 part 1).**
  Both mutated the working copy (disk content, and for `snapshot()` the
  working-copy change's `fileSnapshot` too) without ever calling
  `oplog.recordOperation()`. An edit typed into a change's working copy via
  either was therefore completely invisible to `undo()`/`operations.restore()`
  — the change kept its post-edit content forever regardless of which
  operation you restored to, because there was no oplog entry to target and
  no "before" snapshot for `computeGraphReversal()` to find. Both now follow
  the same "snapshot the before-state, then record" pattern every other
  mutator in this file already uses (see `describe()`), including a
  `changeSnapshot` for `snapshot()` (which mutates a `ChangeGraph` node in
  place) and a `view.fileSnapshot` for both.
- **`squash()`, `rebase()`/`moveChange()`, and `abandon()` now record a
  "files before" snapshot as part of their own operation (#43 part 1).**
  `computeGraphReversal()` reconstructs "the state right after operation X"
  by scanning forward from X for the first LATER operation that recorded a
  `view.fileSnapshot` "before" value. These three operations never recorded
  one, so restoring to a point right before one of them ran had nothing
  accurate to fall back on: the scan would skip straight over the gap and
  either find nothing (leaving disk untouched) or land on a much later,
  unrelated operation's "before" value — the wrong point in time entirely.
  Reproduced via a stack-walk (build a chain of describe/new/write/squash/
  describe operations, `operations.restore()` to every operation in it, and
  compare on-disk files against an independently-tracked expectation) — this
  is what surfaces as "a forward restore to an earlier op loses a file that
  was added between a squash and the target". All three now capture disk
  state before mutating anything and include it in their own `view`.
- **`undo()`/`redo()`/`operations.restore()` now record disk state right
  before THEMSELVES ran, not the landing/target operation's own "before"
  value (#43 part 1).** All three used to record `view: landingView` (or
  `redoneView`/`targetOp.view`) verbatim — reusing that OTHER operation's
  own recorded `fileSnapshot`, which represents disk state before THAT
  operation ran, not before this undo/redo/restore call mutated anything.
  A later `restore()`/`undo()` scanning forward past one of these would then
  pick up that stale, wrong snapshot. Each now captures its own disk state
  immediately before applying its reversal and merges it into the pointer
  fields (`workingCopy`/`heads`/`bookmarks`) it still legitimately inherits
  from the landing operation.
- **`view.heads` no longer silently drops live heads (#43 part 1).** Every
  operation that recorded `view.heads` hand-wrote it as either `[]` or a
  single changeId — whatever that specific call happened to touch —
  instead of the repository's actual current head set. `squash()` in
  particular recorded the destination changeId even when squashing the
  working copy creates a fresh new tip on top of it (so `heads` pointed at
  the parent, not the tip), and any operation that didn't itself touch an
  untouched sibling branch silently reported only one head where two
  existed. Added `computeCurrentHeads()` (every non-abandoned change with no
  non-abandoned child) and switched `squash()`/`rebase()`/`moveChange()`/
  `abandon()`/`conflicts.resolve()` to use it.
- **`log()` now hides orphans that are purely internal rewrite/undo
  artifacts, even once they differ from their reverted parent (#43 part 2).**
  The #37(b) fix hid an orphan only while it stayed exactly empty relative
  to its CURRENT parent. Two shapes slip past that once undo() is involved:
  (a) `squash()`'s synthetic post-squash `@`, if that squash is later undone
  and the same undo reverts the destination's content out from under it —
  the orphan's frozen (post-squash) `fileSnapshot` no longer matches the
  destination's (reverted, pre-squash) one, even though nothing about the
  orphan itself changed; (b) `new()`'s freshly created change, if something
  writes into it before an `undo()` unwinds back past the `new()`. Both
  `squash()`'s synthetic working-copy change and `new()`'s created change
  are now tagged `autoCreated: true` at creation, and the revset engine's
  `_computeHiddenOrphans()` hides an unreachable, undescribed change if it's
  EITHER still empty relative to its parent OR `autoCreated` — the latter
  doesn't need to re-diff against a parent that may no longer resemble what
  the change was actually created from.
- **`rebase()`/`moveChange()` now writes real conflict-marker text into the
  working copy instead of leaving the pre-rebase ("ours") content verbatim
  (#43 part 3) — behavioral change.** Rebase already recorded a detected
  conflict correctly as data (via `conflicts.addConflict()`), but never
  touched the file's actual content: `change.fileSnapshot` (and, when the
  rebased change was checked out, the on-disk file) kept showing whatever
  content it had before the rebase, with no indication a conflict existed
  short of calling `conflicts.list()` separately. It now calls
  `jj.conflicts.markers()` for each detected conflict (reusing that
  existing marker-formatting logic rather than re-deriving it a second way)
  and writes the result into both `change.fileSnapshot` and, when
  applicable, the working copy on disk.
- **`conflicts.resolve()` now records an operation, so a resolution can be
  undone (#43 part 4).** It wrote the resolved content straight to disk and
  mutated the `ConflictModel`'s persisted state directly, with no
  `oplog.recordOperation()` call at all — resolving a conflict was
  completely invisible to `undo()`/`operations.restore()`. It now captures
  a `changeSnapshot` of the working-copy change, a `conflictsSnapshot` of
  the pre-resolve conflict state (deep-cloned — `resolveConflict()` mutates
  the same conflict object in place, so a naive `Object.fromEntries()` over
  the live `Map` would otherwise leave the "before" snapshot aliased to the
  post-mutation object), and a `view.fileSnapshot`, then records them.

### Not fixed (punted)

- **#43 part 5 (minor): `edit()` of a non-leaf change doesn't rebase its
  descendants' file content.** An initial fix (propagate the edited
  ancestor's content onto descendants when moving away from it) was
  implemented and then reverted: it directly conflicts with `absorb()`'s own
  job of folding a working-copy edit back into the ancestor it actually
  belongs to — with the auto-rebase in place, `edit()` + `write()` +
  `edit()`-away already changes the descendant before `absorb()` ever runs,
  so `absorb()` finds nothing left to do (caught by the existing
  `tests/integration/absorb.test.js` "should work after edit()" test).
  Fixing this properly needs to account for that interaction; left for a
  follow-up.

### Testing

1859 tests passing (12 new regression tests, matched by a new negative
control confirming that 12 of them fail against the pre-fix code — the
other 3 are supplementary correctness checks that already held, e.g.
"a descendant's own edit is never clobbered"); lint (0 errors),
format:check, typecheck, and build all still green; all 12 `examples/*.mjs`
run clean; branch coverage 90.07% (gate: 90%). New test file:
`tests/integration/issue-43-restore-reliability.test.js`.

## 1.9.2 — 2026-09-26 — auto-snapshot mtime comparison (#41)

### Fixed

- **`getModifiedFiles()`/`snapshot()` no longer treat every previously-tracked
  file as "modified" on every call (#41).** Both compared `fs.stat().mtime`
  values with `!==`. `mtime` is a `Date`, and `fs.promises.stat()` returns a
  fresh `Date` instance on every call — two stats of the same, unchanged file
  are never `===`/`!==`-equal even when the underlying timestamp is
  identical (object identity, not value equality). Fixed by normalizing both
  sides through a new `mtimeMs()` helper before comparing, and by storing
  tracked mtimes as plain epoch-ms numbers going forward (numbers round-trip
  through the JSON-based `Storage` persistence exactly, unlike `Date`, which
  serializes to an ISO string and never comes back as a `Date` on reload).
  `mtimeMs()` deliberately duck-types the Date case (checks for a `.getTime`
  method) rather than using `instanceof Date`: under Jest's
  `--experimental-vm-modules`, each test file's `Date` constructor can be a
  different realm than the one `fs`'s internal `Stats` object was built
  with, so a real `Date` from `fs.promises.stat()` can fail `instanceof
  Date` — silently reintroducing the exact bug this fix is for, only inside
  the test suite that's supposed to catch it.

  **Real-world impact, not just a wrong return value.** Every repository
  created with a Git backend wraps `graph.updateChange()` in middleware that
  syncs to Git and mints a new commit (`syncChangeToGit()`). Because
  `autoSnapshotWorkingCopy()` — which runs before `status()`/`describe()`/
  `diff()`/`read()`/`file.*` — treated the file list as "always modified", it
  called `graph.updateChange()` on essentially every one of those calls even
  when nothing on disk had changed, silently minting a spurious Git commit
  and changing the working-copy change's `commitId` each time. This is
  exactly what forced the `{ autoSnapshot: false }` workaround added in
  `tests/integration/undo-restore-residuals.test.js` for issue #37(c) (see
  PR #40) — that test's own before/after `commitId` comparisons were being
  contaminated by these spurious commits. That workaround has been removed
  now that the underlying bug is fixed; the test passes with auto-snapshot
  enabled.

  **Why existing tests never caught this.** The in-memory `MockFS` fixture
  used across almost this whole test suite stores `mtime` as a plain
  `Date.now()` number, not a `Date` instance — numbers compare by value with
  `!==`, so `MockFS`-backed tests never exercised the object-identity bug a
  real filesystem's `Date`-returning `stat()` hits on every call. Added
  regression tests in `tests/unit/core/working-copy.test.js` using a
  `RealDateStatFS` wrapper that returns a fresh `Date` instance per `stat()`
  call (mirroring real `fs` semantics) and asserting that two consecutive
  `getModifiedFiles()`/`snapshot()` calls with no real file changes in
  between report zero modified/added/deleted files. Verified against a
  negative control: reverting just the comparison fix reproduces exactly the
  "every tracked file looks modified" symptom described in #41.

### Testing

1839 tests passing (2 new regression tests for #41), including the
previously-`autoSnapshot: false`-gated issue #37(c) test now passing with
auto-snapshot enabled; lint (0 errors), format:check, typecheck, and build
all green; all 12 `examples/*.mjs` run clean.

## 1.9.1 — 2026-09-26 — undo/restore/abandon/squash follow-ups

Three bug-fix follow-ups to 1.9.0's undo/abandon/squash work (#29/#30),
found by continued use of the same graph/working-copy machinery. Grouped
into one patch release because all three touch overlapping code
(`computeGraphReversal()`/`applyGraphReversal()`, the `all()` revset, and
the synthetic-empty-change pattern `new()`/`squash()` share).

### Fixed

- **`restore()`/`undo()` now record their own `changeSnapshot`, so undoing
  a restore (or undoing an undo) actually reverts something (#37a).**
  1.9.0 taught `describe()`/`squash()`/`abandon()` to snapshot the
  ChangeGraph state they were about to overwrite so a later `undo()` could
  put it back — but `undo()` and `operations.restore()` themselves never
  did the same for THEIR OWN oplog entries. Repro: `describe("old")` →
  `describe("new")` → `restore(<op before the second describe>)` (now
  "old") → `undo()`. Expected: back to "new". Actual: still "old", because
  the restore's own oplog entry carried no `changeSnapshot` for
  `computeGraphReversal()` to find — undoing it moved the working-copy
  pointer/files but left the change record exactly as the restore had
  left it. Both `undo()` and `restore()` now capture ground-truth "what
  am I about to overwrite" (the same way `undo()` already did for
  `redo()`'s benefit, under `redoChangeSnapshot`) and record it as their
  own `changeSnapshot`. Extended `redo()` the same way for symmetry, since
  it shares the identical gap.
- **`log()` no longer lists changes orphaned by an undone `new()`/`squash()`
  (#37b).** `undo()`/`redo()`/`operations.restore()` deliberately never
  delete a change record a reverted `new()`/`squash()` created — they only
  un-reference it (matching real jj's "hidden, not gone" model for
  unreachable commits, and this package's own history-editing tests rely
  on rebasing back onto one still working) — but `log()`'s default
  `all()` revset was a flat `graph.getAll()`, so the orphan kept showing
  up as an ordinary visible change forever. `all()`/`builtin_log()` now
  exclude changes that are BOTH unreachable from every tracked head
  (working copy, bookmarks, tags — the closest available proxy for real
  jj's explicitly-maintained View heads, since this package doesn't thread
  the operation log's `view.heads` through to the revset engine) AND
  "discardable" (no file diff versus its own parent, and undescribed —
  including this package's own `'(no description)'`/`'(no description
  set)'` sentinel strings, which `new()`/`squash()` write when no message
  is given). The change record itself is still resolvable directly by its
  change id, matching real jj's hidden-not-gone semantics for unreachable
  commits. Merge commits are conservatively never treated as "empty" by
  this rule.
- **`undo()`/`restore()` now restore the ORIGINAL commit id instead of
  minting a new one (#37c).** Reverting a `changeSnapshot` went through
  the same `graph.updateChange()` every normal mutation uses, which fires
  the git-sync middleware and creates a brand-new commit from the
  *current* tree — even though the snapshot being reapplied already
  carried the correct, original commit id from before the reverted
  operation ran. Since undo/restore are pure reverts, not edits, this
  undermined the "change id survives, commit id only changes on content
  edit" story for the revert itself. `applyGraphReversal()` (used by both
  `undo()` and `restore()`) and `redo()`'s equivalent now write the
  snapshot verbatim via the un-wrapped graph store, bypassing the git-sync
  hook entirely and restoring the original commit id byte-for-byte.
- **`abandon()` of the working-copy change now moves `@` off it (#38).**
  `abandon(<changeId of @>)` correctly marked the change abandoned but
  left `@` pointing at it — `status()`/`log()` kept showing the working
  copy sitting on a change flagged abandoned. Real jj instead moves `@` to
  a new empty change on the abandoned change's own parent(s). `abandon()`
  now detects that case and calls `new({ parents: change.parents })` —
  reusing `new()`'s own "create an empty change with given parents" logic
  rather than duplicating it — which is exactly the workaround callers
  previously had to reach for themselves.
- **`squash()` of the working-copy change no longer gives the new `@` an
  empty `fileSnapshot` (#39).** 1.9.0 fixed `squash()` to actually move
  the source's file content into the destination (#30), but when the
  squashed source WAS the working-copy change, the new `@` squash creates
  afterward was still hard-coded to `fileSnapshot: {}` instead of starting
  from the destination's (now-merged) tree — so `status()`/`snapshot()`
  saw every on-disk file as untracked/new until something rewrote it and
  triggered a fresh auto-snapshot. The new `@` now starts as a copy of the
  destination's `fileSnapshot`, matching real `jj squash` (the new
  working-copy change looks identical to its new parent until you touch
  something), and the working directory is synced to match too (a no-op
  in the common case where source's parent already was the destination,
  but necessary whenever they aren't adjacent).

### Testing

1837 tests passing, including 12 new regression tests added by this pass;
lint (0 errors), format:check, typecheck, and build all still green; all
12 `examples/*.mjs` run clean. New test files:
`tests/integration/undo-restore-residuals.test.js` (#37a/b/c),
`tests/integration/abandon-working-copy.test.js` (#38),
`tests/integration/squash-working-copy-file-snapshot.test.js` (#39). Each
fix was verified against a negative control (reverting just that fix
reproduces the exact wrong behavior described in its issue) before moving
to the next.

## 1.9.0 — merge the scoped and unscoped version lineages

No code change — a deliberate, one-time exception to this family's usual
"version restarts at 0.0.0 on a scope move" convention, forced by making
the unscoped `isomorphic-jj` mirror permanent (see the unscoped-mirror
workflow's own history) rather than a one-off "final release" bridge:
`isomorphic-jj`'s unscoped name already had real published history through
**1.8.0** from before the `@johnhenry/*` rename, while the scoped package
had separately restarted at 0.0.0 and reached 0.4.0. Both names publish
the same version on every release from here on, so the shared version has
to sit above BOTH names' currently-published maximum, or the unscoped
mirror's `npm install isomorphic-jj` would move npm's `latest` tag
*backward* in version number the moment it published. `1.9.0` is one
minor above the unscoped side's existing 1.8.0 ceiling — chosen over a
patch bump because this release also carries real new functionality
(0.3.0/0.4.0's `jj converge`, N-way divergence resolution, and the four
other jj-v0.45 fixes), not just the version-numbering fix itself.

Going forward, `publish.yml`/`publish-unscoped.yml` both preflight-check
that the tag being published is strictly greater than whatever's
currently live under EITHER name before publishing either one, so this
can't silently regress again.

## 0.4.0 — `converge()` resolves any number of divergent copies

Follow-up to 0.3.0's `converge()` (#32): it originally capped automatic
resolution at exactly two divergent copies, throwing `CONVERGE_AMBIGUOUS`
for a third. That cap is gone — `converge()` now resolves any number of
copies of one change id in a single call. Real jj's own CLI still only
converges one *change id* per invocation as of v0.45.1 (an explicit TODO
in its own source: "consider adding logic to deal with more than one
divergent change-id in one invocation"), which is what this package's
changeId-at-a-time API already matched — this follow-up instead closes
the gap in what happens *within* that one change id, where real jj's
underlying engine (`TruncatedEvolutionGraph`/`find_divergent_changes`)
already resolves every divergent revision together, not just a pair.

### Changed

- **`converge()` is N-way, not pairwise.** The per-path resolution rule
  generalizes directly: for each file, collect every DISTINCT value across
  all copies that differs from the shared base. Zero distinct changed
  values means nobody touched it; exactly one means only one side (or
  several copies that happened to make the identical change) touched it,
  and that value wins; two or more is a genuine conflict between that many
  copies. `CONVERGE_AMBIGUOUS` no longer exists — there is nothing left for
  it to guard against.
- **A conflict with more than two disagreeing copies carries a new `sides`
  shape.** Every other conflict in this codebase (from `merge()`/
  `rebase()`) is inherently two-sided and keeps `sides: { base, left,
  right }`. An N-way `converge()` conflict instead gets `sides: { base,
  versions }`, where `versions` is `Array<{ commitId, content }>` — one
  entry per distinct disagreeing value, so a caller can tell which
  divergent copy contributed which content without decoding a fixed
  left/right pair. Added `ConflictModel.createNWayConflict()` as the one
  place that builds this shape.

## 0.3.0 — Track jj through v0.45.1

Five fixes/additions found via real usage of isomorphic-jj in a browser
showcase app (ORRERY), spanning the browser entry, op-log/undo, and
graph-rewrite (squash/rebase/abandon) machinery — grouped into one release
because several of them touch the same shared machinery. Also closes the
version gap to jj v0.45.1 (v0.45.0 added `jj converge`; v0.45.1 was
patch-only, no JS-relevant changes).

### Fixed

- **The `/browser` entry can now actually run in a bundle (#28).**
  `createBrowserFS()` called `require('@isomorphic-git/lightning-fs')`,
  which doesn't exist in an ESM browser bundle; it's now an async
  `import()`, and also accepts an injected `fs` (an instance, or a
  LightningFS-shaped constructor) so callers can bring `memfs` or their
  own. The four protobuf-backed stores (`JJCheckout`, `JJTreeState`,
  `JJOperationStore`, `JJViewStore`) loaded their `.proto` schemas via
  `protobuf.load()` against a `__dirname`-derived filesystem path, which
  has no meaning in a bundle; they now build a `protobufjs` `Root` from
  precompiled reflection JSON (`src/protos/*.json.js`, regenerated by
  `npm run build:protos`, wired into `npm run build`) via the
  dependency-free `protobufjs/light.js` entry point. Bundling a real
  scratch app (`esbuild --platform=browser`) against the fix surfaced
  several more Node-only assumptions that block a real browser run, fixed
  the same way (isomorphic, not bundler-specific hacks): a bare
  `import path from 'path'` (→ `src/utils/posix-path.js`, a tiny
  POSIX-only join/dirname/resolve — this also fixes a latent Windows bug,
  since Node's `path.join` uses backslashes there and git/jj paths must
  never); `import crypto from 'crypto'` / dynamic `import('crypto')` (→
  `randomHex()` in `id-generation.js`, built on the `crypto.getRandomValues`
  global that file already used elsewhere); direct `Buffer.from`/
  `Buffer.isBuffer` calls (→ `src/utils/bytes.js`, which only ever needs
  `Uint8Array` and prefers a real `Buffer` when present so existing Node
  behavior is unchanged); `fs.promises.mkdir(p, { recursive: true })`
  (LightningFS silently ignores `recursive` and throws `ENOENT` on a
  missing parent — `src/utils/mkdirp.js` walks and creates each segment
  instead); and a few `readFile`/`writeFile` calls using the hyphenated
  `'utf-8'` spelling (LightningFS only accepts the exact string `'utf8'`).
  Verified end-to-end by bundling a scratch app and running it in real
  headless Chromium: createBrowserFS → createJJ → git.init → write →
  describe → log all completed successfully against IndexedDB-backed
  LightningFS.
- **`undo()`/`operations.restore()` now revert graph rewrites, and `undo()`
  walks progressively further back instead of undoing itself (#29).**
  `squash()`/`moveChange()` (rebase)/`abandon()` never recorded a
  changeSnapshot, so undo() had nothing to restore their in-place
  ChangeGraph mutations — the DAG stayed rewritten after "undoing" them.
  They now do, the same mechanism issue #12 introduced for `describe()`.
  Calling `undo()` twice also only undid the undo: since `undo()` is
  itself recorded as a new operation, a second `undo()` naively targeting
  the log's raw parent chain landed back on the just-undone operation
  instead of stepping further into the past — contradicting real jj's
  documented behavior (`jj-undo(1)`: "If jj undo is used repeatedly, it
  will restore increasingly older operations"). A new `resolveUndoTarget()`
  recognizes 'undo'/'redo' bookkeeping operations in the log and steps
  past them. `operations.restore()` previously only touched bookmarks and
  the working-copy pointer; it now shares the same
  `computeGraphReversal()`/`applyGraphReversal()` primitive as `undo()`/
  `redo()` to fully revert the graph, files, and conflict state to any
  earlier operation. Also fixed in passing: `undo()` used to
  unconditionally clear ALL conflicts whenever the operation being undone
  hadn't recorded its own conflict snapshot (true for every op except
  `merge()`) — undoing an unrelated `describe()` silently wiped conflicts
  from an earlier, unrelated `merge()`.
- **`squash()` merges file content, not just descriptions (#30).** It
  combined the two descriptions into the destination but never moved the
  source change's file contents into it — the squashed change's tree was
  left completely unchanged. It now computes what source actually changed
  relative to its own parent (added/modified/deleted paths) and folds just
  that diff onto dest, rather than overwriting dest's whole snapshot with
  source's.
- **`abandon(changeId)` re-parents children (#30).** It set the abandoned
  flag but left children pointing at the abandoned commit; it now
  re-parents every child onto the abandoned change's own parent(s)
  (matching real `jj abandon`), including making a child a root when the
  abandoned change had no parent.
- **`edit()`/`new()` fully sync the working copy (#30).** They wrote the
  target change's files but only ever overlaid them on top of whatever was
  already on disk, so a file present in the previously-checked-out change
  but absent from the target leaked into the next snapshot. Both now go
  through a shared `syncWorkingCopyFiles()` helper that deletes every
  currently-tracked file NOT in the target snapshot in addition to writing
  everything the target has. `new()` previously didn't touch the working
  directory at all when targeting a change other than the current head's
  default parent; it now checks the target out too.
- **`rebase()` performs a real three-way merge and detects conflicts
  (#31).** Rebasing a change onto a sibling that edited the same lines
  kept the rebased change's file contents verbatim and recorded no
  conflict. `moveChange()` (which `rebase()` delegates to) now runs the
  same `detectConflicts()` three-way merge `merge()` already used, against
  (old base = the change's own parent before reparenting, old commit = the
  change's own content, new base = the new parent's content), recording
  any detected conflict the same way `merge()` does.

### Added

- **`converge(changeId)` — auto-resolve divergent commits (#32, jj
  v0.45.0).** A change is divergent when more than one visible commit
  shares its change id; this package's `divergent()` revset already
  modeled that (`c.divergent === true`, plus a changeId-occurrence count
  across the graph), but nothing ever actually produced a divergent
  change — the flag was set nowhere, and `ChangeGraph.nodes` being a
  `Map<changeId, change>` made two entries genuinely sharing a changeId
  structurally impossible via `addChange()`. `ChangeGraph.addDivergentCopy()`
  is the actual producer: it stores a second commit under a synthetic
  internal key while keeping its own `changeId` field equal to the
  original's, which is what activates `divergent()` for real (previously
  dead code) and gives `converge()` something to resolve.
  `converge({ changeId })` (a bare changeId string also works) attempts
  automatic resolution using the same three-way-merge/conflict-detection
  machinery `rebase()` uses (#31) — reused, not duplicated a third time in
  this codebase. On success, it creates one replacement commit (a fresh
  commit id, the merged file content, combined description) under the same
  change id and drops the superseded copy. On a genuine per-path conflict,
  it's reported as data (`{ resolved: false, conflicts }`), matching
  `merge()`'s own non-throwing convention for conflicts, and the conflict
  is recorded the normal way. Throws `NOT_DIVERGENT` when there's nothing
  to converge, and `CONVERGE_AMBIGUOUS` when more than two visible copies
  exist — automatic resolution only attempts a pairwise merge, matching
  real jj's non-interactive mode aborting resolution it can't disambiguate
  rather than guessing.
- **`ChangeGraph.deleteChange()`** — outright removal of a change record,
  as distinct from `abandon()`'s soft-delete (`abandoned: true`) flag.
  Added for undo()/redo()/operations.restore() to reverse an `addChange()`
  when winding the graph back (#29), though in practice undo() never calls
  it — see the doc comment on `computeGraphReversal()` for why a newly
  created change is deliberately left in the graph (unreferenced, not
  deleted) rather than torn down, matching real jj's "hidden, not gone"
  model for unreachable commits.

### Judgment calls worth flagging

- **`write()`'s commit id/fileSnapshot staying stale until the next
  snapshot is intentional, not a bug (#30).** jj has no staging area, but
  real jj also doesn't recompute a tree/commit hash on every file write —
  only when an actual `jj` command runs and snapshots the working copy.
  `write()` is the equivalent of editing a file with your OS's own tools
  outside of jj; `describe()`/`new()`/`edit()`/`status()`/etc. are the
  equivalent of running a jj command. Documented rather than changed.
- **Divergent copies are modeled as "another commit sharing a changeId",
  not "two independent changeIds grouped together" (#32)** — matching what
  the pre-existing (if previously non-functional) `divergent()` revset
  already implied, rather than inventing a parallel representation.
  Converge only handles the common case where the two copies share the
  same parent(s) (a real divergence — two rewrites of one prior position
  in history) and are leaves (no children of their own); this package's
  graph model references parents by changeId, not by a more granular
  commit-level pointer the way real jj's does, so a divergent copy's own
  independent descendants aren't distinguishable from the primary copy's —
  documented as a known limitation of the simplified graph model rather
  than a full rewrite of how parent/child edges are stored.

### Testing

1823 tests passing (was 1732 at the start of this pass); lint (0 errors),
format:check, typecheck, and build all still green. New test files:
`tests/integration/undo-redo-graph-rewrites.test.js`,
`tests/integration/squash-merge-abandon-reparent-file-sync.test.js`,
`tests/integration/rebase-conflict-detection.test.js`,
`tests/integration/converge.test.js`, plus new unit coverage for
`src/utils/posix-path.js`, `src/utils/bytes.js`, `src/utils/mkdirp.js`,
and `ChangeGraph`'s `deleteChange()`/`addDivergentCopy()`/
`getDivergentSiblings()`/`deleteDivergentCopy()`.

## 0.2.0 — 2026-09-02

The first `@johnhenry/isomorphic-jj` release since 0.1.0, and the first
scoped release to carry the audit fixes from PR #19 below — **the published
0.1.0 tarball on npm predates #19** and does not include them.

### Fixed (PR #19 — audit findings)

Fixes all 8 findings from a bug-hunt audit of the storage/operation-log,
undo/redo, revset, and Git-push layers:

- **Same-process storage locking.** `Storage.appendLine()`/`write()` did
  read-then-write with no lock, so concurrent same-process calls (e.g. a
  user command racing `BackgroundOps`'s autosnapshot) could silently drop an
  entry. Added a path-keyed in-process async mutex (`src/utils/mutex.js`)
  that serializes the full critical section for both methods. Scoped to
  same-process concurrency per the audit's guidance; cross-process locking
  is a follow-up.
- **`undo()` now reverts in-place content mutations.** Previously it never
  restored `ChangeGraph`/tag mutations made in place. `describe()` now
  snapshots the affected `ChangeGraph` node before mutating it (mirroring
  the existing `fileSnapshot` pattern), and `undo()` restores it.
  `operations.revert()` now also diffs/restores `tags`, not just
  `bookmarks`.
- **Ambiguous change-id prefixes now throw `AMBIGUOUS_ID`.** `show()`
  previously resolved an ambiguous prefix silently to the first match; it
  now throws `AMBIGUOUS_ID` listing all matches.
- **`push()` surfaces categorized error codes.** Previously all per-ref
  errors were swallowed into a bare ref name. Rejected refs now carry a
  categorized `code` (`AUTH_FAILED`/`NETWORK_ERROR`/`NON_FAST_FORWARD`/
  `OTHER`) and `reason` so callers can tell an auth failure apart from a
  non-fast-forward rejection instead of guessing.
- **Conflict-marker newline fix.** Markers could fuse content onto boundary
  markers when content lacked a trailing newline; now forces a newline
  separator for non-empty content.
- **Atomic protobuf writes.** `jj-operation-store.js`, `jj-view-store.js`,
  and `jj-tree-state.js` risked a truncated/undecodable file on a mid-write
  crash. Now route through a shared `atomicWriteFile()` temp+rename helper
  (`src/utils/atomic-write.js`).
- **Weak temp-file naming fixed alongside storage locking** by adding a
  random suffix, so two concurrent writes can't collide on the same temp
  filename.
- **Open-ended revset ranges** (`..b`, `a..`, `::`) failed with a
  misleading "invalid IDs" error; they now delegate to the existing
  `ancestors()`/`descendants()`/`all()` implementations.

Closes #11–#18. See [PR #19](https://github.com/johnhenry/isomorphic-jj/pull/19).

### CI (PR #20)

- Dropped macOS from the test matrix — hosted macOS runners are scarce/slow
  to schedule and this is a pure-JS library with no native code path; Linux
  + Windows already cover realistic cross-platform risk. See
  [PR #20](https://github.com/johnhenry/isomorphic-jj/pull/20).

### Documentation overhaul: examples suite

- **New `examples/` directory: 12 numbered, runnable examples** covering the
  core loop (init/describe/new/log), stable-ID stacked changes, history
  editing (split/squash/abandon/duplicate), branching and merging (including
  `new({ parents })` for true merge changes), first-class conflicts, revsets,
  bookmarks + tags (with the v0.44 `tag.track()` surface), Git interop,
  configuration layers, undo/oplog/time travel, the `file.*` namespace, and
  browser usage. Each example runs in a temp directory, cleans up after
  itself, and *asserts* what it demonstrates, so the set doubles as a smoke
  test. `npm run examples` runs the loop; `npm run example:NN` runs one.
- **Example 08 exercises real `git.clone()`/`git.push()`/`git.fetch()` with
  zero network**: it builds a bare fixture repo with the git CLI and serves
  it on 127.0.0.1 through `git http-backend` (buffering request bodies so
  CGI gets a `CONTENT_LENGTH` — isomorphic-git sends chunked bodies). Skips
  cleanly where the git CLI is unavailable.
- **CI**: the test workflow now runs the examples loop as a smoke step on
  one matrix leg (ubuntu-latest / Node 22), deliberately a different leg
  than the coverage gate.
- Companion docs for the site (opensource.johnhenry.me) were written from
  this repo's README/API/MIGRATION/CONFIGURATION material in the same pass;
  behavioral quirks the examples surfaced (e.g. `file()` matching snapshots
  rather than modifications, duration revsets needing committer timestamps,
  `init()` after `git.clone()` re-rooting `refs/heads/main`) are documented
  there rather than papered over.

### Publishing

- `@johnhenry/isomorphic-jj@0.2.0` is published from `main`. A final
  unscoped bridge release, `isomorphic-jj@1.8.0` (same code as this
  release), will follow so existing unscoped installs get one more version
  pointing at the new package before the unscoped name is deprecated.

## 0.1.0 — Track jj through v0.44

Jujutsu shipped v0.44.0 (2026-08-05) since isomorphic-jj's last parity pass
(v1.5.0/README, which tracked jj through v0.43). This release closes the gap
for the parts of v0.43–v0.44 that are in scope for a headless, browser-safe
reimplementation of jj's model — a library, not the `jj` CLI's terminal UX or
its Rust process/Git-plumbing internals.

### Added

- **`tag.track({ name, remote })` / `tag.untrack({ name })`** — jj v0.44 made
  tags remote-trackable the same way bookmarks already were, and added `jj
  tag track`/`untrack` to manage that per-tag. `TagStore` now persists
  tracking state (`{ remote, remoteName }` per local tag name) the same way
  `BookmarkStore` already did for bookmarks, and `tag.list()` includes a
  `tracking: { remote, ref }` field once a tag is tracked. The on-disk
  `tags.json` format gained a `{ tags, tracked }` envelope; the old flat
  `{ name: changeId }` format is still read for backward compatibility.
- **`builtin_log()` revset function** — jj v0.44 added `builtin_log()` as an
  alias for the revset the built-in `jj log` uses by default, so a custom
  `revsets.log` config can extend it instead of duplicating it. isomorphic-jj's
  `log()` has always defaulted to `all()` when no revset is given, so
  `builtin_log()` is wired to the same set and can be composed like any other
  revset function (`builtin_log() & mine()`).
- **`file.search({ ..., nameOnly: true })`** — jj v0.44 changed `jj file
  search`'s default CLI output to print every matched *line* (prefixed with
  its file path), moving the old "just the file paths" behavior behind a new
  `--name-only` flag. isomorphic-jj's `file.search()` already returned
  structured per-line matches (`{ path, lineNumber, line }`) — that was
  already the new default — so the only gap was the old, path-only shape;
  `{ nameOnly: true }` now returns a deduplicated `string[]` of matching
  paths, matching `--name-only`.

### Changed

- **`git_refs()` / `git_head()` revsets are now documented as deprecated.**
  Upstream jj deprecated both in favor of `bookmarks()`/`tags()`/`@`, then
  removed them outright in jj v0.43 (calling them in real jj now errors).
  isomorphic-jj keeps them working — removing a function outright is a
  breaking API change this pass didn't want to force on existing callers
  unilaterally — but they're no longer listed in the revset engine's
  "did you mean" suggestion text, and their JSDoc now calls out the upstream
  removal and recommends `bookmarks()`/`tags()`/`@` instead. See "Not
  changed" below for the case for a harder break in a future major version.

### Testing

1714 tests passing (was 1701); lint (0 errors), format:check, typecheck, and
build all still green.

### Not changed (needs a human design call)

jj v0.43–v0.44 included several changes this pass deliberately left alone:

- **`jj run`** (v0.43 new command, gained `--passthrough`/`--ignore-changes`/
  `--ignore-errors`/oldest-first-ordering in v0.44) — runs an arbitrary
  subprocess against each revision's own private working copy. isomorphic-jj
  doesn't shell out to anything and has to keep working in browsers with no
  process/filesystem access; "run a command" doesn't have an isomorphic
  equivalent. Adding it would mean either a Node-only stub (inconsistent with
  the rest of the API surface) or scope-creeping into a job-runner. Flagging
  for a maintainer decision rather than guessing.
- **Auto-importing remote tags/bookmarks during `git.fetch()`.** jj v0.44's
  headline change is that `jj git fetch` now fetches tags the same way it
  fetches bookmarks — as `<name>@<remote>`, auto-tracked by default. Wiring
  that up properly for tags would need `git.fetch()` to actually populate
  `TagStore`'s (and, by the same logic, `BookmarkStore`'s) remote-tracking
  state from the fetched refs. Investigating this surfaced a **pre-existing**
  gap: `git.fetch()` already doesn't call `bookmarks.setRemote()` for fetched
  bookmarks today, even though `BookmarkStore.setRemote()`/`getRemote()` have
  existed since v0.4 — remote ref sync was never wired all the way through at
  the fetch call site. Building tag-fetch-tracking on top of that gap would
  mean either (a) fixing the older bookmark gap too as a drive-by, our
  papering over an inconsistency where tags "worked" and bookmarks didn't, or
  (b) building a second, tag-only special case. Both are judgment calls
  about a real architectural gap, not a mechanical port of one version's
  changelog — left for a maintainer to decide. `tag.track()`/`untrack()`
  (added this pass) at least let callers record and query tracking intent by
  hand in the meantime.
- **`jj git clone --tag=PATTERN` / `--fetch-tags` removal.** Real jj replaced
  `--fetch-tags=all|none|included` with `--tag=PATTERN` in v0.44. isojj's
  `git.clone()`/`git.fetch()` never exposed CLI-shaped `--fetch-tags` flags in
  the first place (just a boolean `noTags`), so there's no removed flag to
  mirror; a `PATTERN`-based tag filter for clone/fetch would be new surface
  area tied to the fetch-tracking gap above.
- **`jj git push --allow-conflicts`.** Real jj normally refuses to push
  commits containing conflicts unless this flag is passed. isojj's
  `git.push()` doesn't currently check for conflicts before pushing at all —
  there's no existing guard to add a bypass flag for. Adding the guard itself
  (and then the bypass) is more surface area than a one-version parity pass.
- **CLI argument parsing "last occurrence wins" (v0.44).** Checked
  `bin/isojj.js`'s `parseArgs()`: it already stores each `--flag` into a
  plain object keyed by flag name, so repeating a flag already naturally
  overwrites the earlier value with no error — this was already jj v0.44's
  new behavior by construction. No change needed.
- **`try(expr, fallback...)` template function, `jj workspace list` root
  display, `diff.stat.max-bar-width`, `colors.crossed-out`, Gerrit/config-gc/
  `/etc/jj` config-discovery changes.** These are jj's template engine and
  terminal/config-file layers, which isomorphic-jj's CLI (a thin, generic
  API-argument passthrough — see `bin/isojj.js`) doesn't attempt to replicate
  1:1 for any command. Out of scope for this pass; noted here for
  completeness of the v0.43/v0.44 diff.

## 0.0.0

- **Renamed: `isomorphic-jj` is now `@johnhenry/isomorphic-jj`, restarted at 0.0.0.** Same library, same API — a new address and era, not a maturity signal (1.7.0 lineage).

  ```sh
  npm install @johnhenry/isomorphic-jj
  ```


All notable changes to isomorphic-jj are documented here. The project tracks the
[Jujutsu (jj)](https://github.com/jj-vcs/jj) CLI; each release notes the upstream
jj version whose semantics it targets.

## [1.7.0] — Real revset parser, testable/UX-improved CLI, background-ops fix

Closes out the remaining known-issue backlog.

### Changed — revset engine rewritten around a real tokenizer + parser + AST

`RevsetEngine.evaluate()` previously matched the whole trimmed expression
against one long chain of regexes, one per construct. This had two real bugs:

- **Nested function-call arguments silently mis-parsed.** A non-greedy regex
  like `/^roots\((.+?)\)$/` truncates at the *first* `)` it sees, so
  `roots(ancestors(x))` never worked — the previous "fix" for this was a
  one-off hand-rolled paren-counter used only by `reachable()`.
- **No real operator precedence.** Mixed `&`/`|`/`~` expressions were
  resolved by checking `.includes(' & ')` before `' | '` before `' ~ '`
  regardless of the expression's actual structure.

The expression is now tokenized and parsed into a small AST via a real
recursive-descent / precedence-climbing parser (`&`/`~` at one precedence
tier, `|` lower, both left-associative), which is then evaluated by walking
the tree. This is purely a parsing-layer replacement — every per-function
filter/traversal method (`filterByAuthor`, `getAncestors`, `findForkPoint`,
etc.) is untouched, and **all 183 pre-existing revset tests pass unchanged**.

New capabilities (all strictly additive — nothing that worked before changed
behavior):
- Function-call arguments can nest arbitrarily deep: `roots(ancestors(x))`,
  `heads(roots(ancestors(x)))`, etc.
- Parenthesized grouping: `(a | b) & c`.
- Quote-aware argument splitting: `description("a, b, and c")` no longer
  mis-splits on the comma inside the quoted string.
- Whitespace around `&`/`|`/`~` is now optional (`a|b` works, not just `a | b`).

### Fixed — background-ops (td-488842)

`enableAutoSnapshot()`'s timer callback awaited only `queue()`'s immediate
`{ id, promise }` handle, not the operation's own settling `promise`. Since
`queue()` resolves as soon as the operation is *enqueued* (not once it
finishes), a later `describe()` rejection landed on the unobserved promise
and became an unhandled promise rejection instead of reaching the
surrounding `catch`. Now awaits the returned `promise` too.

### Changed — CLI (`bin/isojj.js`) rewritten to be testable, with real bugs fixed

The CLI had zero tests (calling `process.exit()` at import time made it
untestable) and several real bugs:
- **Made testable**: `parseArgs`/`formatOutput`/`findRepoRoot`/
  `loadGitBackend`/`run` are now exported; `run()` returns an exit code
  instead of calling `process.exit()` directly, guarded behind an
  is-this-the-entrypoint check.
- **Fixed a parsing bug**: boolean flags (`dryRun`, `json`, `force`,
  `interactive`, etc.) used to swallow the next token as a fake "value",
  silently dropping a following positional — `describe --dryRun "fix typo"`
  lost the commit message. Boolean flags never consume the next token now;
  `--flag=true`/`--flag=false` is coerced to a real boolean.
- **Fixed a latent bug**: the CLI's own error message promised searching
  "any parent up to mount point /" for a `.jj` repo but never actually did
  so. Added `findRepoRoot()` to walk up parent directories like git/jj, so
  the CLI now works from any subdirectory of a repo.
- **Wired up the real Git backend**: the CLI never passed `git`/`http` to
  `createJJ()`, so `isojj init` silently ran in storage-only "mock" mode
  with no real `.git` directory. It now dynamically imports isomorphic-git
  (an optional peer dependency) when present, falling back gracefully when
  it isn't.
- Added a full test suite (`tests/integration/cli.test.js`) and included
  `bin/**/*.js` in coverage collection.

### Testing

1701 tests passing (was 1671); lint, format:check, typecheck, coverage
(91.2% branches), and build all green.

## [1.6.1] — Bugfix batch

Fixes nine real, pre-existing defects that the v1.5/v1.6 coverage push
surfaced and documented (each had a test asserting the buggy behavior with a
`// BUG:` note — those tests now assert the corrected behavior instead).

### Fixed

- **`bookmarks([pattern])` revset returned `[undefined]`.** `filterBookmarks()`
  read `bookmark.target`, but `BookmarkStore.list()` returns objects keyed
  `changeId`. It now reads `bookmark.changeId`.
- **`show()` never attributed bookmarks to a change**, for the same
  `.target` vs. `.changeId` mismatch. Fixed the same way.
- **`bookmark.delete()`'s not-found guard was dead code.** It called
  `bookmarks.get(name)` without `await`, so the "truthy Promise" always
  passed the guard; the store's own `BOOKMARK_NOT_FOUND` was reached
  instead of the friendlier method-level `NOT_FOUND`. Added the missing
  `await`.
- **`operations.revert()` on a bookmark-move operation always threw
  `BOOKMARK_EXISTS`.** Its "moved bookmark" branch called `bookmarks.set()`
  (create-only) to move the bookmark back, but the bookmark still exists
  during a move-revert. Changed to `bookmarks.move()`.
- **`ChangeGraph.getAncestors()` returned duplicate ancestors on
  diamond-shaped history** (e.g. `a<-b`, `a<-c`, `b,c<-d`). A node was only
  marked visited when dequeued, so a shared ancestor reachable via two
  parents could be enqueued twice. Nodes are now marked visited the moment
  they're enqueued.
- **`matchesPattern()` (merge driver registry) broke `**` glob patterns.**
  Literal dots were escaped *after* `**` had already been converted to
  `.*`, corrupting it into `\.*` (zero-or-more literal dots) instead of "any
  characters". Dots are now escaped before the glob substitutions.
- **`IsomorphicGitBackend.getCurrentTree()` always threw
  `TREE_READ_FAILED`.** It called `git.writeTree({ fs, dir })` without the
  library's required `tree` argument (`git.writeTree` writes a single,
  already-built tree — it doesn't build one from the working directory).
  Reimplemented to walk the git index (`STAGE`) and build the nested tree
  bottom-up, verified to produce the same oid as an equivalent real commit.
- **`ConflictModel._tryMergeDriver()`'s "no custom driver" guard never
  matched.** It compared `driver === this.mergeDriverRegistry.defaultDriver`,
  but `MergeDriverRegistry` never set a `defaultDriver` property (always
  `undefined`), so every file was routed through the generic three-way
  merge driver instead of falling back to the richer path-based conflict-type
  detection. `MergeDriverRegistry` now exposes `defaultDriver`.
- **`IsomorphicGitBackend.stageAll()` double-wrapped per-file errors.** A
  specific `STAGE_FILE_FAILED` thrown for one file was immediately re-wrapped
  by the surrounding `catch` as the generic `STAGE_FAILED`, hiding the more
  useful code. The outer catch now re-throws an already-categorized
  `JJError` as-is.

## [1.6.0] — Automatic working-copy snapshotting

Closes a long-standing fidelity gap: the library now **walks the working
directory on disk** and reconciles tracked state before read/commit operations,
so files created, modified, or deleted **out-of-band** (an editor, the shell,
`git checkout`) are picked up — matching jj's "snapshot before every command".
Previously only files written through `jj.write()` were ever tracked, so
`status`/`describe`/`diff`/`file.search`/`read` couldn't see anything else.

### Added

- `WorkingCopy.walk()` — recursively lists working-directory files (excluding
  `.git`, `.jj`, `node_modules`), robust across Node fs and in-memory fses.
- `WorkingCopy.snapshot()` — reconciles tracked file state with disk, returning
  `{ added, modified, deleted }`; honors sparse patterns.
- `jj.snapshot()` — public method to trigger a snapshot explicitly.
- `createJJ({ autoSnapshot })` option (default `true`) to opt out of the
  automatic behavior.

### Changed

- `describe()`, `status()`, `diff()`, `read()`, `file.list()`, and
  `file.search()` now auto-snapshot the working copy first (when operating on
  `@`), so they reflect on-disk reality. `status()` now returns real `added` and
  `removed` lists (previously always empty).
- A tracked file deleted on disk is now gracefully untracked on the next
  snapshot instead of making `describe()` throw `SNAPSHOT_FILE_FAILED` (that
  path still applies under `{ autoSnapshot: false }`).

## [1.5.0] — Parity refresh (tracks jj through v0.43)

This release brings isomorphic-jj up to date with Jujutsu releases v0.31–v0.43,
adds a batch of revset functions and commands, and cleans up the toolchain.

### Added — revset functions (jj v0.31–v0.43)

- `change_id(prefix)` / `commit_id(prefix)` — resolve a change by a hex prefix (jj v0.31).
- `subject(pattern)` — match only the first line of a description (jj v0.26).
- `author_name(x)`, `author_email(x)`, `committer(x)`, `committer_name(x)`,
  `committer_email(x)` — fine-grained signature filters (jj v0.26).
- `signed()` — cryptographically signed changes (jj v0.29).
- `divergent()` — changes flagged as divergent (jj v0.38).
- `merges()` — canonical alias of the existing `merge()`.
- `forks()` — changes with more than one child.
- `first_parent(x)` / `first_ancestors(x)` — first-parent navigation (jj v0.32).
- `fork_point(x)` — youngest common ancestor of a set (jj v0.32).
- `merge_point(x)` — youngest common descendant of a set (implemented ahead of
  upstream; jj stabilized its own `merge_point()` in v0.44 with matching
  semantics — "the point where multiple branches merge").
- `exactly(x, n)` — the set, but errors unless it has exactly `n` elements (jj v0.34).
- `present(x)` — evaluate without erroring on unknown symbols.
- `coalesce(a, b, …)` — the first argument that resolves to a non-empty set.
- `remote_tags([pattern])` — remote (slash-qualified) tag targets (jj v0.38).
- `ancestors(x, depth)` — generalized to accept any nested revset plus an
  optional depth limit (previously accepted only a bare 32-hex change ID).

### Added — commands

- `revert({ revision })` — canonical replacement for `backout()` (jj renamed
  `backout` → `revert` and removed `backout` in v0.35). `backout()` remains as a
  deprecated alias.
- `redo()` — progressively re-applies operations reverted by `undo()` (jj v0.33).
- `sign()` / `unsign()` — record and clear signature metadata on a change (jj
  v0.27). Previously hard `UNSUPPORTED_OPERATION` stubs; now implemented as
  metadata operations that light up the `signed()` revset. (A pure-JS library
  cannot verify GPG/SSH keys, so cryptographic verification is still delegated to
  the Git layer.)
- `file.search({ pattern })` — search tracked file contents, regex by default
  with `{ kind: 'substring' }` for literal matches (jj v0.37 / v0.41).
- `bookmark.advance({ name, to })` — move a bookmark forward only; refuses
  non-descendant targets (jj v0.39).
- `tag.set({ name, changeId })` — create-or-move (upsert) a tag (jj v0.35).

### Fixed

- **`tags()` revset now works.** It was a stub returning `[]` even though a
  `TagStore` existed; the `RevsetEngine` is now wired to the tag store and
  `tags()` / `tags(pattern)` return real results.
- **Duplicate `conflicts` key in the API object.** The raw `ConflictModel` was
  exposed under the same key as the public `conflicts` namespace and silently
  shadowed. The raw model is now available as `jj.conflictModel`.
- **`npm run lint` was completely broken** — the ESLint config was authored as an
  ES module in a `"type": "module"` package. Renamed to `.eslintrc.cjs` and
  fixed; the source tree now lints clean (0 errors).
- Latent `fail()` calls in tests (removed from jest-circus) replaced with `throw`.
- Removed an unnecessary try/catch, an empty catch block, an unused import, and
  several unused variables flagged by the newly-working linter.

### Changed

- `tsconfig.json` now includes the DOM/WebWorker libs and Node types so the
  type-check reflects the library's real isomorphic runtime.
- Expanded the `isojj` CLI: `--version`, a far more complete `help`, positional
  argument handling for `log`/`describe`/`file.*`, and generic pass-through of
  all `--flags` so every API method is reachable from the CLI.

## [1.4.3] and earlier

See the git history and [ROADMAP.md](./ROADMAP.md) for the v0.1–v1.4 development
record (core model, history editing, Git backend, first-class conflicts, revset
query language, workspaces, browser support, events, and full v1.0 JJ CLI parity).
