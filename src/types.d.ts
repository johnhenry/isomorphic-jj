/**
 * TypeScript type definitions for isomorphic-jj
 *
 * This file provides type safety for the isomorphic-jj API.
 */

// ============================================================================
// Core Types
// ============================================================================

/**
 * Unique identifier for a change (stable across rewrites)
 */
export type ChangeID = string;

/**
 * Git commit hash (mutable, changes on rewrite)
 */
export type CommitID = string;

/**
 * Unique identifier for an operation in the operation log
 */
export type OperationID = string;

/**
 * Git tree hash reference
 */
export type TreeRef = string;

/**
 * Revset expression for querying changes
 */
export type Revset = string;

// ============================================================================
// User and Author Types
// ============================================================================

/**
 * User information for commits and operations
 */
export interface User {
  name: string;
  email: string;
}

/**
 * Author information with timestamp
 */
export interface Author extends User {
  /** ISO 8601, as every timestamp here */
  timestamp: string;
  /** Of an imported commit, in minutes, as `Date.getTimezoneOffset()` has it. Absent for UTC */
  timezoneOffset?: number;
}

/**
 * User information for operation log
 */
export interface OperationUser extends User {
  hostname: string;
}

// ============================================================================
// Change and Commit Types
// ============================================================================

/**
 * A change in the repository
 */
export interface Change {
  changeId: ChangeID;
  commitId: CommitID;
  parents: ChangeID[];
  tree: TreeRef;
  author: Author;
  committer: Author;
  description: string;
  timestamp: string;
  fileSnapshot?: Record<string, FileSnapshot>;
  /** The files of `fileSnapshot` that are executable. */
  executables?: string[];
  metadata?: Record<string, any>;
  abandoned?: boolean;
  /** After `sign()` */
  signed?: boolean;
  signature?: Signature;
}

/**
 * What `sign()` records. It is no cryptographic signature.
 */
export interface Signature {
  status: string;
  backend: string;
  key: string | null;
  timestamp: string;
}

/**
 * What a snapshot holds for one file: its text, or, for a file that is binary,
 * over 1 MB, a symbolic link or was unreadable, a reference that starts with a NUL
 * character. Use `read({ path, changeId })` to get the content of any of them.
 */
export type FileSnapshot = string;

/**
 * Log entry with additional metadata
 */
export interface LogEntry {
  change: Change;
  children: ChangeID[];
  bookmarks: string[];
  remoteBookmarks: Map<string, string[]>;
  isWorkingCopy: boolean;
  hasConflicts: boolean;
}

// ============================================================================
// Operation Log Types
// ============================================================================

/**
 * An operation in the operation log
 */
export interface Operation {
  id: OperationID;
  timestamp: string;
  user: OperationUser;
  description: string;
  parents: OperationID[];
  view: View;
  metadata?: Record<string, any>;
}

/**
 * Repository view at a specific operation
 */
export interface View {
  /** Only those that the operation is about */
  bookmarks: Record<string, ChangeID>;
  remoteBookmarks: Record<string, any>;
  /** Empty for an operation that does not change them */
  heads: ChangeID[];
  workingCopy: ChangeID;
}

/**
 * What `operations.at()` gives: the repository as it was then, to look at
 */
export interface PastRepository {
  /**
   * What {@link JJ.log} gave then: the changes with the description, the files and the parents
   * of that time. `@`, bookmarks and tags in `revset` are those of that time too.
   */
  log(opts?: LogOptions & { count?: false }): Promise<Change[]>;
  log(opts: LogOptions & { count: true }): Promise<number>;
  status(): Promise<{
    workingCopy: ChangeID;
    operation: OperationID;
    timestamp: string;
    description: string;
  }>;
}

// ============================================================================
// Bookmark Types
// ============================================================================

/**
 * A bookmark (named pointer to a change)
 */
export interface Bookmark {
  name: string;
  changeId: ChangeID;
  /** `null` for a local one */
  remote: string | null;
  /** Of one from a remote: the commit that the branch is at there */
  commitId?: string;
  tracking?: { remote: string; ref: string };
}

// ============================================================================
// Conflict Types
// ============================================================================

/**
 * Types of conflicts. `'driver-conflict'` is used when a registered merge
 * driver (see `MergeDriverRegistry`) itself reports a conflict, instead of
 * one of the built-in path-conflict categories.
 */
export type ConflictType =
  'content' | 'path' | 'add-add' | 'delete-modify' | 'modify-delete' | 'driver-conflict';

/**
 * The competing values a conflict is between. The common, two-way case
 * (from `merge()`/`rebase()`) populates whichever of `base`/`left`/`right`
 * actually exist for that path (e.g. `{ left, right }` for an add-add
 * conflict, `{ base, left, right }` for a three-way content conflict).
 *
 * `converge()`'s N-way path (more than two divergent copies of one change,
 * see `ConflictModel.createNWayConflict()`) instead populates `base` and
 * `versions`: one entry per distinct value found across all copies that
 * differs from `base`, each paired with (one of) the commitId(s) that has
 * it.
 */
/** A side is an entry as in {@link FileSnapshot}: text, or a reference. */
export interface ConflictSides {
  base?: string | Uint8Array;
  left?: string | Uint8Array;
  right?: string | Uint8Array;
  versions?: Array<{ commitId: string; content: string | Uint8Array }>;
}

/**
 * A conflict in the repository
 */
export interface Conflict {
  conflictId: string;
  path: string;
  type: ConflictType;
  sides: ConflictSides;
  message: string;
  resolved: boolean;
  timestamp: string;
  /** Once it is resolved */
  resolution?: { type: string; [key: string]: any };
  resolvedAt?: string;
  /**
   * The changes in which the file has the markers of this conflict: the one that got the
   * conflict, and those above it that do not edit the file.
   */
  changes?: string[];
  /**
   * With type `'path'`: one side has a file or a link at `path`, and the other one a
   * directory. The change `changeId` kept `left`. Each side has all files that it has
   * there, by path.
   */
  files?: { left: Record<string, FileSnapshot>; right: Record<string, FileSnapshot> };
  executables?: { left: string[]; right: string[] };
  changeId?: ChangeID;
  /** Present when a merge driver attempted and failed to resolve this conflict. */
  driverFailed?: boolean;
  driverError?: string;
}

/**
 * Conflict resolution
 */
export type ConflictResolution =
  { side: 'ours' | 'theirs' | 'base' } | { content: Uint8Array | string };

// ============================================================================
// Workspace Types
// ============================================================================

/**
 * A workspace (working copy)
 */
export interface Workspace {
  id: string;
  path: string;
  name: string;
  /** `null` when it was added without one */
  changeId: ChangeID | null;
  created: string;
}

// ============================================================================
// File Operation Types
// ============================================================================

/**
 * File metadata
 */
export interface FileInfo {
  path: string;
  size: number;
  mode: number;
  mtime: Date;
}

/**
 * Working copy status
 */
export interface Status {
  workingCopy: Change;
  modified: string[];
  added: string[];
  removed: string[];
  /**
   * Files in the repository directory whose name cannot be recorded, because
   * Windows or macOS would take it for something else (`git~1`, `.git.`). With a Git
   * backend also those that isomorphic-git does not write (`...`, `git~2`, `a\\b`).
   * Also files of the user that nothing tracks, where the change has one of that name.
   */
  notRecorded: string[];
  conflicts: Conflict[];
}

/**
 * Repository statistics
 */
export interface RepositoryStats {
  changes: {
    total: number;
    active: number;
    abandoned: number;
    mine: number;
    merges: number;
    empty: number;
    /** By email, or by name without one */
    byAuthor: Record<string, number>;
  };
  files: {
    /** In all changes */
    total: number;
    list: string[];
    /** How many, by extension with the dot */
    byExtension: Record<string, number>;
  };
  authors: {
    total: number;
    breakdown: Record<string, number>;
  };
  bookmarks: {
    total: number;
    local: number;
    remote: number;
  };
  operations: {
    total: number;
    /** Its description */
    latest: string;
  };
  currentUser: User;
}

// ============================================================================
// Configuration and Options Types
// ============================================================================

/**
 * Filesystem interface (Node fs or LightningFS compatible)
 */
export interface FileSystem {
  // The options are loose so that Node's own `fs`, LightningFS and custom
  // implementations all fit: each has its own, narrower option types.
  promises: {
    readFile(path: string, options?: any): Promise<string | Uint8Array>;
    writeFile(path: string, data: string | Uint8Array, options?: any): Promise<unknown>;
    mkdir(path: string, options?: any): Promise<unknown>;
    readdir(path: string): Promise<string[]>;
    stat(path: string): Promise<{ size: number; mtime: Date; isDirectory(): boolean }>;
    unlink(path: string): Promise<unknown>;
    rmdir(path: string, options?: any): Promise<unknown>;
  };
}

/**
 * HTTP client for network operations, as in `isomorphic-git/http/node` and `/http/web`
 */
export interface HttpClient {
  request(args: any): Promise<any>;
}

/**
 * @deprecated These hooks never run. Listen to the events `change:updating` and `change:updated`.
 */
export interface HookContext {
  operation: string;
  changeId?: ChangeID;
  change?: Change;
  user?: User;
}

/**
 * @deprecated These hooks never run. Listen to the events `change:updating` and `change:updated`.
 */
export interface Hooks {
  preCommit?: (context: HookContext) => Promise<void>;
  postCommit?: (context: HookContext) => Promise<void>;
}

/**
 * JJ repository creation options
 */
export interface CreateJJOptions {
  /** Filesystem implementation (Node fs, LightningFS, etc.) */
  fs: FileSystem;
  /** Repository directory path */
  dir: string;
  /** isomorphic-git instance (enables Git backend) */
  git?: any;
  /** HTTP client for network operations */
  http?: HttpClient;
  /** CORS proxy used by git.clone/fetch/push */
  corsProxy?: string;
  /** Default author, used when the repository has no configured user */
  author?: { name?: string; email?: string };
  /** Default progress callback for git.clone/fetch/push */
  onProgress?: (event: any) => void;
  /** Backend name or instance */
  backend?: string | any;
  /** @deprecated These hooks never run. Listen to the events `change:updating` and `change:updated`. */
  hooks?: Hooks;
  /**
   * Automatically snapshot the working directory (disk-walk) before
   * read/commit operations so out-of-band file changes are picked up.
   * Defaults to `true`; set `false` to only track files written via jj.write().
   */
  autoSnapshot?: boolean;

  /**
   * How long a method waits for another process or instance that works on the repository, in
   * milliseconds. After that it throws `LOCKED`. It waits for another method of this instance
   * until that one is done, or got nothing done for so long. Defaults to 60000.
   */
  lockTimeout?: number;

  /**
   * After a commit made with Git, or a switch to another branch, put a new working-copy
   * change on top of that commit before the next command, as `jj` does. Defaults to `false`,
   * where the methods that make commits throw `GIT_HEAD_MOVED`. The next major version will
   * default to `true`.
   */
  followHead?: boolean;
  /**
   * `log()` and revsets have all commits of the Git history, as in `jj`, and not only what was
   * imported as a change. Default: false. The next major version turns it on
   */
  gitHistory?: boolean;
}

/**
 * Repository initialization options
 */
export interface InitOptions {
  userName?: string;
  userEmail?: string;
  colocate?: boolean;
  defaultRemote?: string;
}

/**
 * Write file arguments
 */
export interface WriteArgs {
  path: string;
  data: Uint8Array | string;
  /**
   * Put the file in the change although `.gitignore` or another exclude file names it
   * (matches `jj file track --include-ignored`). Without it such a file is only written to disk.
   */
  track?: boolean;
}

/**
 * Read file arguments
 */
export interface ReadArgs {
  path: string;
  changeId?: ChangeID;
  encoding?: 'utf-8' | 'binary';
}

/**
 * Move file arguments
 */
export interface MoveFileArgs {
  from: string;
  /**
   * When the change tracks this name, and `from` is an ignored file that it does not track,
   * the content gets into the change and its commit. A warning names both files.
   */
  to: string;
  /**
   * Put the file in the change although `.gitignore` or another exclude file names it
   * (matches `jj file track --include-ignored`). Without it such a file is only written to disk.
   */
  track?: boolean;
}

/**
 * Move change (rebase) arguments
 */
export interface MoveChangeArgs {
  /** Change ID to move (also accepts 'from' or 'source') */
  changeId?: ChangeID;
  /** Source change ID (alias for changeId) */
  from?: ChangeID;
  /** Source change ID (alias for changeId) */
  source?: ChangeID;
  /** New parent change ID (also accepts 'to' or 'destination') */
  newParent?: ChangeID;
  /** Destination change ID (alias for newParent) */
  to?: ChangeID;
  /** Destination change ID (alias for newParent) */
  destination?: ChangeID;
  /** Is ignored: the whole change moves */
  paths?: string[];
}

/**
 * Remove file arguments
 */
export interface RemoveArgs {
  path: string;
}

/**
 * List files arguments
 */
export interface ListFilesArgs {
  changeId?: ChangeID;
}

/**
 * Read stream arguments (Node.js only)
 */
export interface ReadStreamArgs {
  path: string;
  changeId?: ChangeID;
  encoding?: string;
}

/**
 * Write stream arguments (Node.js only)
 */
export interface WriteStreamArgs {
  path: string;
  encoding?: string;
  /**
   * Put the file in the change although `.gitignore` or another exclude file names it
   * (matches `jj file track --include-ignored`). Without it such a file is only written to disk.
   */
  track?: boolean;
}

/**
 * Describe change arguments
 */
export interface DescribeArgs {
  message?: string;
  /** Change to describe (default: the working-copy change). */
  changeId?: ChangeID;
  /** Older spelling of `changeId`. */
  revision?: ChangeID;
  /** Alias for `changeId`. */
  change?: ChangeID;
  author?: User;
  metadata?: Record<string, any>;
}

/**
 * Create new change arguments
 */
export interface NewArgs {
  message?: string;
  parents?: ChangeID | ChangeID[];
  from?: Revset;
  insertAfter?: ChangeID;
  insertBefore?: ChangeID;
  /** Do not record the edits on disk in the current change. */
  preserveSnapshot?: boolean;
}

/**
 * Amend change arguments
 */
export interface AmendArgs {
  message?: string;
  /** Change to describe (default: the working-copy change). */
  changeId?: ChangeID;
  /** Alias for `changeId`. */
  change?: ChangeID;
  /** Alias for `changeId`. */
  revision?: ChangeID;
  author?: User;
  metadata?: Record<string, any>;
}

/**
 * Commit change arguments (describe + new)
 */
export interface CommitArgs {
  message?: string;
  author?: User;
  metadata?: Record<string, any>;
  nextMessage?: string;
}

/**
 * Edit change arguments
 */
export interface EditArgs {
  changeId: Revset;
}

/**
 * Squash changes arguments
 */
export interface SquashArgs {
  /** Change to take from (default: the working-copy change). */
  source?: ChangeID;
  /** Alias for `source`. */
  from?: ChangeID;
  /** Change that gets it (default: the parent of the working-copy change). */
  dest?: ChangeID;
  /** Alias for `dest`. */
  into?: ChangeID;
  /** Alias for `dest`. */
  to?: ChangeID;
  /** New description of `dest`. */
  message?: string;
}

/**
 * Split change arguments
 */
export interface SplitArgs {
  changeId: ChangeID;
  description1?: string;
  description2?: string;
  /**
   * Files and directories for the first part. The second part, on top, has the rest.
   * Without it, the first part has all, and the second does nothing.
   */
  paths?: string[];
}

/**
 * Rebase change arguments (matches `jj rebase`)
 */
export interface RebaseArgs {
  changeId: ChangeID;
  newParent: ChangeID;
  /** Is ignored: the whole change moves. To move some files only, `split()` it first */
  paths?: string[];
}

/**
 * Abandon change arguments
 */
export interface AbandonArgs {
  /** Change to abandon (default: the working-copy change); '@' is accepted. */
  changeId?: ChangeID;
  /** Alias for `changeId`. */
  revision?: ChangeID;
  /** Alias for `changeId`. */
  change?: ChangeID;
  /**
   * Leave the files of the changes above as they are. They have what the abandoned change
   * did then (default: false).
   */
  restoreDescendants?: boolean;
}

/**
 * Un-abandon change arguments
 */
export interface UnabandonArgs {
  changeId: ChangeID;
}

/**
 * Converge (auto-resolve divergent copies) arguments
 */
export interface ConvergeArgs {
  changeId: ChangeID;
}

/**
 * Converge result
 */
export interface ConvergeResult {
  changeId: ChangeID;
  /** Whether the divergent copies were successfully merged into one. */
  resolved: boolean;
  /** Per-path conflicts found — non-empty only when `resolved` is false. */
  conflicts: Conflict[];
  /** The resulting commit id, present only when `resolved` is true. */
  commitId?: string;
}

/**
 * Log query options
 */
export interface LogOptions {
  revset?: Revset;
  limit?: number;
  /** How many to skip, before `limit` counts. */
  offset?: number;
  /** If true, return count of commits instead of commit objects */
  count?: boolean;
}

/**
 * Show change arguments
 */
export interface ShowArgs {
  /** Default: `@` */
  change?: Revset;
  /** The same as `change` */
  changeId?: Revset;
}

/**
 * Obslog options
 */
export interface ObslogOptions {
  /** Default: all operations */
  changeId?: ChangeID;
  /** The same as `changeId` */
  change?: ChangeID;
  limit?: number;
}

/**
 * Undo options
 */
export interface UndoOptions {
  /** @deprecated Refused: each call undoes one operation. */
  count?: never;
}

/**
 * Resolve conflict arguments
 */
export interface ResolveConflictArgs {
  change: Revset;
  path: string;
  resolution: ConflictResolution;
}

/**
 * Merge arguments
 */
export interface MergeArgs {
  /** Bookmark name, change ID, or a revset for one change. */
  source: Revset;
  /** The merge goes into the working copy; any other change here is an error. */
  dest?: Revset;
  message?: string;
  /** Report what would happen without writing files. */
  dryRun?: boolean;
  /** Per-merge drivers, pattern -> driver. */
  drivers?: MergeDrivers;
}

/**
 * Bookmark set arguments
 */
export interface BookmarkSetArgs {
  name: string;
  changeId: ChangeID;
}

/**
 * Bookmark create arguments
 */
export interface BookmarkCreateArgs {
  name: string;
  changeId: ChangeID;
}

/**
 * Bookmark move arguments
 */
export interface BookmarkMoveArgs {
  name: string;
  to: ChangeID;
}

/**
 * Bookmark delete arguments
 */
export interface BookmarkDeleteArgs {
  name: string;
}

/**
 * Bookmark rename arguments (matches `jj bookmark rename`)
 */
export interface BookmarkRenameArgs {
  oldName: string;
  newName: string;
}

/**
 * Bookmark track arguments (matches `jj bookmark track`)
 */
export interface BookmarkTrackArgs {
  name: string;
  remote?: string;
}

/**
 * Bookmark untrack arguments (matches `jj bookmark untrack`)
 */
export interface BookmarkUntrackArgs {
  name: string;
}

/**
 * Bookmark forget arguments (matches `jj bookmark forget`)
 */
export interface BookmarkForgetArgs {
  name: string;
  remote?: string;
}

/**
 * Remote add arguments
 */
export interface RemoteAddArgs {
  name: string;
  url: string;
}

/**
 * Remote remove arguments
 */
export interface RemoteRemoveArgs {
  name: string;
}

/**
 * Remote rename arguments
 */
export interface RemoteRenameArgs {
  oldName: string;
  newName: string;
}

/**
 * Remote setUrl arguments
 */
export interface RemoteSetUrlArgs {
  name: string;
  url: string;
}

/**
 * Bookmark list arguments
 */
export interface BookmarkListArgs {
  /** Also those of remotes, such as `origin/main`. Default: false */
  allRemotes?: boolean;
}

/**
 * Remote fetch arguments
 */
export interface RemoteFetchArgs {
  /** Default: the remote of the branch that is checked out, or `origin` */
  remote?: string;
  /**
   * Branches to name in the result. Without it, all are fetched, and those that the remote has
   * deleted go here too
   */
  refs?: string[];
  depth?: number;
  singleBranch?: boolean;
  noTags?: boolean;
  relative?: boolean;
}

/**
 * Remote push arguments
 */
export interface RemotePushArgs {
  remote?: string;
  refs?: string[];
  force?: boolean;
}

/**
 * Git export arguments
 */
export interface GitExportArgs {
  bookmark?: string;
  /** Bookmarks whose branches go there, also when that takes other commits off them. */
  force?: string | string[];
}

/**
 * A change whose Git commit does not have exactly the content of the change. Only
 * commits made by 1.15.0 or earlier can be like that. `describe({ changeId })`
 * makes the commit again, and those of its descendants.
 */
export interface CommitMismatch {
  changeId: ChangeID;
  commitId: CommitID;
  /** Files that differ, or whose content the older version did not record. */
  files: string[];
}

/**
 * Git clone arguments (matches `jj git clone`)
 */
export interface GitCloneArgs {
  url: string;
  dir?: string;
  depth?: number;
  singleBranch?: boolean;
  noTags?: boolean;
  ref?: string;
  onProgress?: (event: any) => void;
  onAuth?: () => Promise<any>;
}

/**
 * Diff arguments (matches `jj diff`)
 */
export interface DiffArgs {
  from?: Revset;
  to?: Revset;
  paths?: string[];
}

/**
 * Next arguments (matches `jj next`)
 */
export interface NextArgs {
  offset?: number;
}

/**
 * Prev arguments (matches `jj prev`)
 */
export interface PrevArgs {
  offset?: number;
}

/**
 * Duplicate arguments (matches `jj duplicate`)
 */
export interface DuplicateArgs {
  /** One change. Without it and `changes`, the working-copy change. */
  changeId?: Revset;
  changes?: Revset[];
  /** What the copies go on top of. Without it, they go where the originals are. */
  destination?: Revset | Revset[];
}

/**
 * Restore arguments (matches `jj restore`)
 */
export interface RestoreArgs {
  from?: Revset;
  to?: Revset;
  paths?: string[];
  /**
   * Also remove the files of `to` that `from` lacks, as `jj restore` does: all of them, or those
   * in `paths`. Ignored and untracked files stay. Default: false
   */
  removeExtra?: boolean;
}

/**
 * File annotate arguments (matches `jj file annotate`)
 */
export interface FileAnnotateArgs {
  path: string;
  changeId?: ChangeID;
}

/**
 * Operation show arguments (matches `jj operation show`)
 */
export interface OperationShowArgs {
  operation: OperationID;
}

/**
 * Operation diff arguments (matches `jj operation diff`)
 */
export interface OperationDiffArgs {
  from: OperationID;
  to: OperationID;
}

/**
 * Operation restore arguments (matches `jj operation restore`)
 */
export interface OperationRestoreArgs {
  operation: OperationID;
}

/**
 * Config get arguments (matches `jj config get`)
 */
export interface ConfigGetArgs {
  name: string;
}

/**
 * Config set arguments (matches `jj config set`)
 */
export interface ConfigSetArgs {
  name: string;
  value: any;
}

/**
 * Workspace add arguments
 */
export interface WorkspaceAddArgs {
  path: string;
  name: string;
  changeId?: ChangeID;
}

/**
 * Workspace remove arguments
 */
export interface WorkspaceRemoveArgs {
  id: string;
  /** Also when files there are not in the change (default: false). */
  force?: boolean;
}

/**
 * Workspace forget arguments (matches `jj workspace forget`)
 */
export interface WorkspaceForgetArgs {
  id: string;
}

/**
 * Workspace rename arguments (matches `jj workspace rename`)
 */
export interface WorkspaceRenameArgs {
  workspace: string;
  newName: string;
}

/**
 * File chmod arguments (Node.js only)
 */
export interface FileChmodArgs {
  path: string;
  mode: number | string;
}

/**
 * File track arguments (stub - throws error)
 */
export interface FileTrackArgs {
  path: string;
}

/**
 * File untrack arguments (stub - throws error)
 */
export interface FileUntrackArgs {
  path: string;
}

/**
 * Parallelize arguments (matches `jj parallelize`)
 */
export interface ParallelizeArgs {
  changes: ChangeID[];
  parent?: ChangeID;
}

/**
 * Operation revert arguments (matches `jj operation revert`)
 */
export interface OperationRevertArgs {
  operation: OperationID;
}

/**
 * Operation abandon arguments (matches `jj operation abandon`)
 */
export interface OperationAbandonArgs {
  operation: OperationID;
}

/**
 * Background operation options
 */
export interface BackgroundOptions {
  debounceMs?: number;
}

// ============================================================================
// Return Types
// ============================================================================

/**
 * Where a change above the changed one kept its version of a file, because both changed it
 * and the two cannot be merged. The field is only there when that happened.
 */
export interface Kept {
  keptVersions?: Array<{ changeId: ChangeID; path: string }>;
}

/**
 * Write operation result
 */
export interface WriteResult extends FileInfo {
  /** `'text'` when `data` was a string */
  type: 'text' | 'binary';
}

/**
 * Move operation result
 */
export interface MoveResult {
  from: string;
  to: string;
  size: number;
  mode: number;
  mtime: Date;
}

/**
 * Remove operation result
 */
export interface RemoveResult extends FileInfo {}

/**
 * Undo operation result
 */
export interface UndoResult {
  undoneOperation: {
    description: string;
    timestamp: string;
    user: OperationUser;
  };
  restoredState: {
    workingCopy: ChangeID;
    heads: ChangeID[];
    fileCount: number;
    /** Files left as they are, because the operation could not read them. */
    notRestored?: string[];
    /** Refs of remotes that Git moved since, and that stay where they are. */
    leftRefs?: Array<{ ref: string; commitId: string | null }>;
  };
}

/**
 * Split operation result
 */
export interface SplitResult {
  original: Change;
  new: Change;
}

/**
 * Merge operation result
 */
export interface MergeResult {
  /** `false` with `dryRun` */
  merged: boolean;
  conflicts: Conflict[];
  /** The common ancestor */
  base: ChangeID;
  /** The working-copy change */
  left: ChangeID;
  /** The change that was merged into it */
  right: ChangeID;
  /** Only with `dryRun` */
  dryRun?: boolean;
}

/**
 * Absorb operation arguments
 */
export interface AbsorbArgs {
  /** Absorb only into this change (default: all the ancestors that wrote the lines) */
  changeId?: ChangeID;
  /** The same as `changeId` */
  destination?: ChangeID;
  /** Dry run mode - don't apply changes */
  dryRun?: boolean;
  /** Absorb only these files and directories */
  paths?: string[];
}

/**
 * Absorb operation result
 */
export interface AbsorbResult {
  /** Whether something was absorbed. Not there with `dryRun` */
  absorbed?: boolean;
  /** Changes affected by the absorb */
  affectedChanges: ChangeID[];
  /** With `dryRun`: whether something would be absorbed */
  wouldAbsorb?: boolean;
  /** With `dryRun`: the files that each change would get, by path */
  preview?: Record<ChangeID, Record<string, FileSnapshot>>;
}

/**
 * What `edit()` returns: the change that is checked out now
 */
export interface EditResult {
  changeId: ChangeID;
  description: string;
  parents: ChangeID[];
  fileCount: number;
  timestamp: string;
  /** Files left as they are on disk, where another program changed them */
  notRestored?: string[];
}

/**
 * Bisect start arguments
 */
export interface BisectStartArgs {
  /** Good change ID */
  good: ChangeID;
  /** Bad change ID */
  bad: ChangeID;
}

/**
 * Bisect state
 */
export interface BisectState {
  /** Whether bisect is active */
  active: boolean;
  // The other fields are there while it is active.
  /** Changes marked as good */
  good?: ChangeID[];
  /** Changes marked as bad */
  bad?: ChangeID[];
  /** Changes that can still be the first bad one */
  candidates?: ChangeID[];
  /** The change to test now; `null` when there is none */
  current?: ChangeID | null;
  /** About how many tests are left */
  remaining?: number;
  /** Whether the first bad change is known: `firstBad` */
  found?: boolean;
  firstBad?: ChangeID;
}

/**
 * What `next()` and `prev()` return
 */
export interface NavigationResult {
  from: ChangeID;
  to: ChangeID;
  /** The same as `to` */
  changeId: ChangeID;
  offset: number;
}

/**
 * What happened to the bookmarks that track one of a remote. Only what there is.
 */
export interface FollowedBookmarks {
  created?: string[];
  moved?: string[];
  deleted?: string[];
  /** Moved or deleted on the remote, and moved here too: they stay where they are */
  diverged?: string[];
}

/**
 * What a fetch returns. A backend of your own can return something else.
 */
export interface FetchResult extends FollowedBookmarks {
  fetchedRefs: Array<{ name: string; oid: string }>;
  /** Their names */
  updatedRefs: string[];
  /** Refs of branches that the remote has deleted. They went here too */
  prunedRefs?: string[];
}

/**
 * What a push returns. A branch that the remote refuses does not throw: it is in
 * `rejectedRefs`. A backend of your own can return something else.
 */
export interface PushResult {
  pushedRefs: Array<{ name: string; oid: string }>;
  rejectedRefs: Array<{ name: string; code: string; reason: string; message: string }>;
  mismatched?: CommitMismatch[];
}

/**
 * Sparse checkout set arguments
 */
export interface SparseSetArgs {
  /** Patterns to set (replaces existing patterns) */
  patterns: string[];
}

/**
 * Sparse checkout add arguments
 */
export interface SparseAddArgs {
  /** Patterns to add to existing sparse checkout */
  patterns: string[];
}

/**
 * Sparse checkout remove arguments
 */
export interface SparseRemoveArgs {
  /** Patterns to remove from sparse checkout */
  patterns: string[];
}

/**
 * Result of the methods that change the sparse patterns
 */
export interface SparseResult {
  /** The patterns now; empty means every file */
  patterns: string[];
  /** Files left as they are on disk, where another program changed them */
  notRestored?: string[];
}

/**
 * Merge driver for custom file merging
 */
export type MergeDriver = (context: {
  path?: string;
  content: { base?: string; ours?: string; theirs?: string };
}) => Promise<MergeDriverResult> | MergeDriverResult;

export interface MergeDriverResult {
  content?: string;
  hasConflict: boolean;
  conflicts?: Array<Record<string, any>>;
}

export interface MergeDriverConfig {
  driver?: MergeDriver;
  merge?: MergeDriver;
  accepts?: { text?: boolean; binary?: boolean };
  timeout?: number;
  strict?: boolean;
}

/** File pattern -> driver */
export type MergeDrivers = Record<string, MergeDriver | MergeDriverConfig>;

/**
 * Merge driver registry
 */
export interface MergeDriverRegistry {
  /** Register custom merge drivers */
  register(drivers: MergeDrivers): void;
  /** Remove the driver registered for a pattern */
  unregister(pattern: string): void;
  /** Get the driver registered for a pattern */
  get(pattern: string): MergeDriver | undefined;
  /** List all registered drivers */
  list(): Array<{ pattern: string; accepts: { text?: boolean; binary?: boolean } }>;
}

// ============================================================================
// Main JJ Repository Interface
// ============================================================================

/**
 * Main JJ repository instance
 */
export interface JJ extends EventTarget {
  // Internal components. Present at runtime, but unstable: not covered by
  // semver, and may change or go away in any release. Writing through them skips
  // the events and operation log entries (so `undo()`) of the public methods.
  /** @internal Unstable. Use `log()`, `show()` and the change methods. */
  graph: any;
  /** @internal Unstable. Use `status()` and the file methods. */
  workingCopy: any;
  /** @internal Unstable. Use `operations`, `undo()` and `redo()`. */
  oplog: any;
  /** @internal Unstable. Use `bookmark`. */
  bookmarks: any;
  /** @internal Unstable. Use `workspace`. */
  workspaces: any;
  /** @internal Unstable. Use `config`. */
  userConfig: any;
  /** @internal Unstable. Use `log({ revset })`. */
  revset: any;
  /** @internal Unstable. Use `conflicts`. */
  conflictModel?: any;
  /** @internal Unstable. Use `git` and `remote`. `null` without a Git backend. */
  backend?: any;
  /** @internal Unstable. Use `background`. `null` until `background.start()`. */
  backgroundOps?: any;
  /**
   * @internal
   * @deprecated Never existed at runtime (always `undefined`); the property is
   * `backend`. Will be removed from the types in a later release.
   */
  gitBackend?: any;

  // Public API
  conflicts: {
    list(opts?: { includeResolved?: boolean }): Promise<Conflict[]>;
    resolve(args: {
      conflictId: string;
      /**
       * The content of the file. The words `'ours'`, `'theirs'` and `'union'` are not
       * content: they do what `strategy` does. As bytes, they are content too. A word
       * with another `strategy` throws `INVALID_ARGUMENT`.
       */
      resolution?: 'ours' | 'theirs' | 'union' | (string & {}) | Uint8Array;
      driver?: string;
      strategy?: 'ours' | 'theirs' | 'union';
    }): Promise<{ resolved: boolean }>;
    resolveAll(args: {
      strategy: 'ours' | 'theirs' | 'union';
      filter?: { path?: string };
    }): Promise<{ resolved: number; total: number }>;
    markers(args: { conflictId: string }): Promise<string>;
    markResolved(args: { conflictId: string }): Promise<{ resolved: boolean }>;
  };
  mergeDrivers: MergeDriverRegistry;

  // Repository lifecycle
  /**
   * Rejects with `ALREADY_INITIALIZED` when there is a repository already: `createJJ()`
   * is enough to open it. After an `init()` that did not finish, it can be called again.
   * With a Git backend also with `GIT_WORKTREE_NOT_SUPPORTED` in an additional Git
   * worktree, with `GIT_FORMAT_NOT_SUPPORTED` for SHA-256 object IDs or a reftable, and
   * with `GIT_SPARSE_CHECKOUT` when `git sparse-checkout` left files out.
   */
  init(opts?: InitOptions): Promise<void>;

  // File operations
  write(args: WriteArgs): Promise<WriteResult>;
  read(args: ReadArgs): Promise<string | Uint8Array>;
  cat(args: ReadArgs): Promise<string | Uint8Array>;
  moveFile(args: MoveFileArgs): Promise<MoveResult>;
  moveChange(args: MoveChangeArgs): Promise<Change & Kept & { conflicts: Conflict[] }>;
  /**
   * @deprecated Use moveFile() for files or moveChange() for history operations
   */
  move(args: MoveFileArgs | MoveChangeArgs): Promise<MoveResult | Change>;
  remove(args: RemoveArgs): Promise<RemoveResult>;
  listFiles(args?: ListFilesArgs): Promise<string[]>;
  readStream(args: ReadStreamArgs): Promise<any>;
  writeStream(args: WriteStreamArgs): Promise<any>;

  // Change operations
  describe(args?: DescribeArgs): Promise<Change & Kept>;
  /** Edit change metadata without modifying content (matches `jj metaedit`). */
  metaedit(args: {
    revision?: ChangeID;
    change?: ChangeID;
    changeId?: ChangeID;
    author?: Partial<User>;
    committer?: Partial<User>;
    description?: string;
    message?: string;
    resetChangeId?: boolean;
  }): Promise<Change>;
  /** `conflicts` is there when several parents differ. */
  // With quotes, as TypeScript reads `new (...)` here as a constructor.
  // prettier-ignore
  'new'(args?: NewArgs): Promise<Change & Kept & { conflicts?: Conflict[] }>;
  amend(args?: AmendArgs): Promise<Change & Kept>;
  commit(args?: CommitArgs): Promise<Change & Kept>;
  edit(args: EditArgs): Promise<EditResult & Kept>;
  status(): Promise<Status & Kept>;
  stats(): Promise<RepositoryStats>;
  /**
   * Snapshot the working directory (disk-walk), reconciling tracked file state
   * and the working-copy change's content with what exists on disk (v1.6).
   * Runs automatically before status/describe/diff/read/file.* unless the repo
   * was created with `{ autoSnapshot: false }`.
   */
  snapshot(): Promise<{ added: string[]; modified: string[]; deleted: string[] } & Kept>;

  // History editing
  squash(args?: SquashArgs): Promise<Change & Kept & { conflicts: Conflict[] }>;
  split(args: SplitArgs): Promise<SplitResult & Kept>;
  rebase(args: RebaseArgs): Promise<Change & Kept & { conflicts: Conflict[] }>;
  /** Returns the abandoned change. */
  abandon(args?: AbandonArgs): Promise<
    Change &
      Kept & {
        /** When the abandoned change was checked out */
        newWorkingCopyChangeId?: ChangeID;
        conflicts?: Conflict[];
      }
  >;
  unabandon(args: UnabandonArgs): Promise<Change & Kept>;
  absorb(args?: AbsorbArgs): Promise<AbsorbResult & Kept>;

  /**
   * Auto-resolve divergent copies of a change — multiple visible commits
   * sharing one change id (see the `divergent()` revset) — by three-way
   * merging them (matches `jj converge`, jj v0.45.0).
   *
   * A genuine per-path conflict is reported as data (`resolved: false`),
   * matching merge()'s own convention, rather than thrown. Throws when
   * there's nothing to converge, or when more than two visible copies
   * exist (automatic resolution only attempts a pairwise merge — matches
   * real jj aborting non-interactive resolution it can't disambiguate).
   */
  converge(args: ConvergeArgs | ChangeID): Promise<ConvergeResult>;

  /**
   * Create a change that reverses another change (matches `jj revert`, v1.5).
   * Canonical replacement for the deprecated `backout()`.
   */
  revert(args: {
    revision?: ChangeID;
    change?: ChangeID;
    changeId?: ChangeID;
    target?: ChangeID;
    message?: string;
  }): Promise<{
    changeId: ChangeID;
    description: string;
    revertedFrom: ChangeID;
    backedOut: ChangeID;
    fileSnapshot: Record<string, string>;
    /** When a later change edited the same lines. */
    conflicts?: Conflict[];
  }>;

  /** @deprecated Use {@link JJ.revert}. Retained for backward compatibility. */
  backout(args: {
    revision?: ChangeID;
    change?: ChangeID;
    changeId?: ChangeID;
    target?: ChangeID;
    message?: string;
  }): Promise<{
    changeId: ChangeID;
    description: string;
    backedOut: ChangeID;
    fileSnapshot: Record<string, string>;
    /** When a later change edited the same lines. */
    conflicts?: Conflict[];
  }>;

  /** Sign a change, recording signature metadata (matches `jj sign`, v1.5). */
  sign(args?: {
    revision?: ChangeID;
    change?: ChangeID;
    changeId?: ChangeID;
    backend?: string;
    key?: string;
  }): Promise<{
    changeId: ChangeID;
    signed: true;
    signature: Signature;
  }>;

  /** Remove signature metadata from a change (matches `jj unsign`, v1.5). */
  unsign(args?: { revision?: ChangeID; change?: ChangeID; changeId?: ChangeID }): Promise<{
    changeId: ChangeID;
    signed: false;
  }>;

  // Queries
  log(opts?: LogOptions & { count?: false }): Promise<Change[]>;
  log(opts: LogOptions & { count: true }): Promise<number>;
  show(args?: ShowArgs): Promise<
    Change & {
      children: ChangeID[];
      bookmarks: string[];
      operations: Array<{ id: OperationID; timestamp: string; description: string }>;
    }
  >;
  obslog(opts?: ObslogOptions): Promise<
    Array<{
      eventType: string;
      description: string;
      operation: OperationID;
      timestamp: string;
      user: OperationUser;
    }>
  >;

  // Operations
  /**
   * Revert the last operation; called again, the one before it. Throws
   * `CANNOT_UNDO` for an operation that cannot be reverted: `git.push`, `clone`
   * and `export`, `workspace.remove`, `operations.abandon`, the one that
   * created the repository, and operations recorded by 1.15.0 or earlier that
   * did not save the state they replaced.
   */
  undo(opts?: UndoOptions): Promise<UndoResult>;
  /** Re-apply an operation previously reverted by {@link JJ.undo} (matches `jj redo`, v1.5). */
  redo(): Promise<{
    redoneOperation: { description: string; undoneOpId: OperationID };
    restoredState: {
      workingCopy: ChangeID;
      heads: ChangeID[];
      fileCount: number;
      /** Files left as they are, because the operation could not read them. */
      notRestored?: string[];
      /** Refs of remotes that Git moved since, and that stay where they are. */
      leftRefs?: Array<{ ref: string; commitId: string | null }>;
    };
  }>;
  operations: {
    /** The newest one first. `offset` skips some, before `limit` counts. */
    list(opts?: { limit?: number; offset?: number }): Promise<Operation[]>;
    at(args: { operation: OperationID }): Promise<PastRepository>;
    show(args: OperationShowArgs): Promise<Operation & { changes: Change[] }>;
    diff(args: OperationDiffArgs): Promise<{
      from: OperationID;
      to: OperationID;
      addedHeads: ChangeID[];
      removedHeads: ChangeID[];
      /** `addedHeads` and `removedHeads` together */
      changes: ChangeID[];
      bookmarkChanges: Record<string, { from?: ChangeID; to?: ChangeID }>;
      /** The names in `bookmarkChanges` */
      bookmarks: string[];
      workingCopyChanged: boolean;
    }>;
    restore(args: OperationRestoreArgs): Promise<{
      restoredTo: OperationID;
      timestamp: string;
      description: string;
      /** Files left as they are, because the operation could not read them. */
      notRestored?: string[];
      /** Refs of remotes that Git moved since, and that stay where they are. */
      leftRefs?: Array<{ ref: string; commitId: string | null }>;
    }>;
    revert(args: OperationRevertArgs): Promise<{
      reverted: OperationID;
      inverseChanges: {
        bookmarks: Record<string, { action: string; from?: ChangeID; to?: ChangeID }>;
        tags: Record<string, { action: string; from?: ChangeID; to?: ChangeID }>;
        heads: ChangeID[];
      };
      description: string;
    }>;
    abandon(args: OperationAbandonArgs): Promise<{
      abandoned: OperationID;
      description: string;
      relinkedChildren: Array<{
        operationId: OperationID;
        oldParents: OperationID[];
        newParents: OperationID[];
      }>;
      newHead: OperationID | null;
    }>;
  };

  // Conflicts
  merge(args: MergeArgs): Promise<MergeResult>;

  /**
   * Interactive conflict resolution (stub - throws error)
   *
   * This method always throws an error explaining that interactive
   * conflict resolution is not supported in JavaScript environments.
   * Use the programmatic conflicts API instead.
   *
   * @throws {JJError} Always throws UNSUPPORTED_OPERATION
   */
  resolve(): Promise<never>;

  // Bookmarks
  bookmark: {
    list(args?: BookmarkListArgs): Promise<Bookmark[]>;
    set(args: BookmarkSetArgs): Promise<{ name: string; changeId: ChangeID }>;
    create(args: BookmarkCreateArgs): Promise<{ name: string; changeId: ChangeID }>;
    move(args: BookmarkMoveArgs): Promise<{ name: string; from: ChangeID; to: ChangeID }>;
    /** Move a bookmark forward only; rejects non-descendant targets (matches `jj bookmark advance`, v1.5). */
    advance(args: {
      name: string;
      to?: ChangeID;
      target?: ChangeID;
      changeId?: ChangeID;
      change?: ChangeID;
      revision?: ChangeID;
    }): Promise<{ name: string; from: ChangeID; to: ChangeID }>;
    delete(args: BookmarkDeleteArgs): Promise<{ deleted: string }>;
    rename(
      args: BookmarkRenameArgs
    ): Promise<{ oldName: string; newName: string; changeId: ChangeID }>;
    track(args: BookmarkTrackArgs): Promise<{
      name: string;
      remote: string;
      tracking: boolean;
      /** When no local bookmark was made, as Git has other commits on a branch of that name. */
      suggestion?: string;
    }>;
    untrack(
      args: BookmarkUntrackArgs
    ): Promise<{ name: string; tracking: boolean; wasTracking: boolean }>;
    forget(args: BookmarkForgetArgs): Promise<{ name: string; remote: string; forgotten: boolean }>;
  };

  /** @deprecated Use {@link JJ.bookmark}, which it is another name of. */
  branch: JJ['bookmark'];

  // Not available outside the command line of jj. Each throws UNSUPPORTED_OPERATION.
  diffedit(args?: any): Promise<never>;
  fix(args?: any): Promise<never>;
  util: {
    completion(): Promise<never>;
    gc(): Promise<never>;
    exec(args?: any): Promise<never>;
    configSchema(): Promise<never>;
  };
  gerrit: { upload(args?: any): Promise<never> };

  // Git operations (only available with Git backend)
  git?: {
    /** Rejects as {@link JJ.init} does. */
    init(opts?: InitOptions): Promise<void>;
    fetch(args?: RemoteFetchArgs): Promise<FetchResult>;
    push(args?: RemotePushArgs): Promise<PushResult>;
    /** Also needed to go on after `GIT_HEAD_MOVED`: a commit was made with Git. */
    import(): Promise<{ imported: string[] } & FollowedBookmarks>;
    export(args?: GitExportArgs): Promise<{
      exported: string[];
      /** Branches with other commits than their bookmark, which was not moved: not changed */
      left?: Array<{ ref: string; commitId: string; bookmarkCommitId: string }>;
      mismatched?: CommitMismatch[];
    }>;
    clone(args: GitCloneArgs): Promise<{ url: string; directory: string; ref: string }>;
    root(): Promise<{ root: string; gitDir: string }>;
    remote: {
      list(): Promise<Array<{ name: string; url: string }>>;
      add(args: RemoteAddArgs): Promise<{ name: string; url: string }>;
      remove(args: RemoteRemoveArgs): Promise<{ removed: string }>;
      rename(args: RemoteRenameArgs): Promise<{ oldName: string; newName: string; url: string }>;
      setUrl(args: RemoteSetUrlArgs): Promise<{ name: string; url: string }>;
    };
  };

  // Remote operations
  remote: {
    add(args: RemoteAddArgs): Promise<{ name: string; url: string }>;
    fetch(args?: RemoteFetchArgs): Promise<FetchResult>;
    push(args?: RemotePushArgs): Promise<PushResult>;
  };

  // File operations (matches JJ CLI file commands)
  file: {
    show(args: ReadArgs): Promise<string | Uint8Array>;
    list(args?: ListFilesArgs): Promise<string[]>;
    /** Search tracked file contents (matches `jj file search`, v1.5). Regex by default. */
    search(args: {
      pattern: string;
      changeId?: ChangeID;
      change?: ChangeID;
      kind?: 'regex' | 'substring';
      path?: string;
      nameOnly?: false;
    }): Promise<Array<{ path: string; lineNumber: number; line: string }>>;
    /** With `nameOnly`, only the matching file paths. */
    search(args: {
      pattern: string;
      changeId?: ChangeID;
      change?: ChangeID;
      kind?: 'regex' | 'substring';
      path?: string;
      nameOnly: true;
    }): Promise<string[]>;
    write(args: WriteArgs): Promise<WriteResult>;
    move(args: MoveFileArgs): Promise<MoveResult>;
    remove(args: RemoveArgs): Promise<RemoveResult>;
    annotate(args: FileAnnotateArgs): Promise<
      Array<{
        lineNumber: number;
        changeId: ChangeID;
        author: Author;
        timestamp: string;
        content: string;
      }>
    >;
    chmod(args: FileChmodArgs): Promise<{
      path: string;
      mode: number;
      modeOctal: string;
    }>;
    /**
     * Track files (stub - throws error)
     *
     * This method always throws an error explaining that explicit
     * file tracking is not needed in JavaScript environments.
     *
     * @throws {JJError} Always throws UNSUPPORTED_OPERATION
     */
    track(args: FileTrackArgs): Promise<never>;
    /**
     * Untrack files (stub - throws error)
     *
     * This method always throws an error explaining that explicit
     * file untracking is not needed in JavaScript environments.
     *
     * @throws {JJError} Always throws UNSUPPORTED_OPERATION
     */
    untrack(args: FileUntrackArgs): Promise<never>;
  };

  // Workspaces
  workspace: {
    add(args: WorkspaceAddArgs): Promise<Workspace>;
    list(): Promise<Workspace[]>;
    remove(args: WorkspaceRemoveArgs): Promise<{ removed: boolean }>;
    forget(args: WorkspaceForgetArgs): Promise<{ forgotten: boolean }>;
    /** Throws `WORKSPACE_NOT_FOUND` for an ID that is not there. */
    get(id: string): Promise<Workspace>;
    rename(args: WorkspaceRenameArgs): Promise<Workspace>;
    root(args?: { workspace?: string }): Promise<string>;
    updateStale(args?: {
      workspace?: string;
    }): Promise<{ updated: number; workspaces: Array<{ id: string; name: string }> }>;
  };

  // Background operations (only available in Node.js)
  background?: {
    start(): Promise<{ started: boolean }>;
    stop(): Promise<{ stopped: boolean }>;
    enableAutoSnapshot(opts?: BackgroundOptions): Promise<void>;
    queue<T>(fn: () => Promise<T>): Promise<{ promise: Promise<T>; id: string }>;
    watch(path: string, callback: (event: string, filename: string) => void): Promise<string>;
    unwatch(id: string): Promise<void>;
    listOperations(opts?: { status?: string }): Array<{
      id: string;
      description: string;
      status: string;
      created: string;
      completed?: string;
      error: string | null;
    }>;
  };

  // Configuration management
  config: {
    get(args: ConfigGetArgs): Promise<any>;
    /** `key` is the same as `name`. */
    set(args: ConfigSetArgs): Promise<{ key: string; name: string; value: any }>;
    list(): Promise<Record<string, any>>;
    /** Reload configuration, optionally merging programmatic overrides. */
    load(opts?: { workspace?: Record<string, any>; override?: Record<string, any> }): Promise<void>;
  };

  // Diff operation
  diff(args?: DiffArgs): Promise<{
    from: ChangeID | null;
    to: ChangeID;
    files: Array<{
      path: string;
      status: 'added' | 'modified' | 'deleted';
      fromContent: string;
      toContent: string;
      /** Set when a side is not UTF-8 text; its content is then a lossy decoding. */
      binary?: boolean;
    }>;
  }>;

  // Helpers to show a change
  template: {
    files(changeId: ChangeID): Promise<string[]>;
    join(array: string[], separator: string): string;
    format_path(path: string): string;
  };

  // Navigation operations
  next(args?: NextArgs): Promise<NavigationResult>;
  prev(args?: PrevArgs): Promise<NavigationResult>;

  // Advanced change operations
  duplicate(args?: DuplicateArgs): Promise<{
    duplicated: Array<{ original: ChangeID; duplicate: ChangeID }>;
    changeIds: ChangeID[];
    /** When the copies do not go together with `destination`. */
    conflicts?: Conflict[];
  }>;
  restore(args?: RestoreArgs): Promise<{
    from: ChangeID;
    to: ChangeID;
    restoredPaths: string[];
    /** With `removeExtra` only */
    removedPaths?: string[];
    /** When the files come from several parents that differ. */
    conflicts?: Conflict[];
  }>;
  parallelize(args: ParallelizeArgs): Promise<{
    parallelized: Array<{
      changeId: ChangeID;
      oldParents?: ChangeID[];
      newParent?: ChangeID;
      alreadyParallel?: boolean;
    }>;
    parent: ChangeID;
    /** When two of them edited the same lines. */
    conflicts?: Conflict[];
  }>;

  /** Take out parents that are ancestors of another parent (matches `jj simplify-parents`). */
  simplifyParents(args: { revision: ChangeID }): Promise<{
    changeId: ChangeID;
    simplified: boolean;
    removedParents?: ChangeID[];
  }>;

  // Bisect operations
  bisect: {
    start(args: BisectStartArgs): Promise<BisectState>;
    good(): Promise<BisectState>;
    bad(): Promise<BisectState>;
    skip(): Promise<BisectState>;
    status(): Promise<BisectState>;
    reset(): Promise<BisectState>;
  };

  // Sparse checkout
  sparse: {
    list(): Promise<string[]>;
    /**
     * Deletes the files outside the patterns from disk, as `jj` does, once the change has
     * exactly their content. Ignored and untracked files and every `.gitignore` stay.
     * `reset()` and `undo()` bring the others back.
     */
    set(args: SparseSetArgs): Promise<SparseResult>;
    add(args: SparseAddArgs): Promise<SparseResult>;
    remove(args: SparseRemoveArgs): Promise<SparseResult>;
    reset(): Promise<SparseResult>;
    clear(): Promise<SparseResult>;
  };

  // Tags (immutable references; `set` is the v1.5 upsert)
  tag: {
    create(args: {
      name: string;
      changeId?: ChangeID;
      change?: ChangeID;
      revision?: ChangeID;
      target?: ChangeID;
    }): Promise<{ name: string; changeId: ChangeID }>;
    /** Create or move a tag (matches `jj tag set`, v1.5). */
    set(args: {
      name: string;
      changeId?: ChangeID;
      change?: ChangeID;
      revision?: ChangeID;
      target?: ChangeID;
    }): Promise<{ name: string; changeId: ChangeID; updated: boolean }>;
    list(args?: {
      pattern?: string;
    }): Promise<
      Array<{ name: string; changeId: ChangeID; tracking?: { remote: string; ref: string } }>
    >;
    delete(args: { name: string }): Promise<{ deleted: string }>;
    /** Track a remote tag (matches `jj tag track`). */
    track(args: {
      name: string;
      remote?: string;
    }): Promise<{ name: string; remote: string; tracking: boolean }>;
    untrack(args: {
      name: string;
    }): Promise<{ name: string; tracking: boolean; wasTracking: boolean }>;
  };
}

// ============================================================================
// Main Export Function
// ============================================================================

/**
 * Create and initialize a JJ repository instance
 *
 * @param options - Configuration options
 * @returns Initialized JJ repository instance
 */
export function createJJ(options: CreateJJOptions): Promise<JJ>;

// ============================================================================
// Built-in merge drivers
// ============================================================================

export const jsonDriver: MergeDriver;
export const packageJsonDriver: MergeDriver;
export const yamlDriver: MergeDriver;
export const markdownDriver: MergeDriver;
export function getBuiltInDrivers(): Record<string, MergeDriver>;

/**
 * JJ error class
 */
export class JJError extends Error {
  code: string;
  suggestion?: string;
  context: Record<string, any>;
  details: Record<string, any>;

  constructor(
    code: string,
    message: string,
    context?: { suggestion?: string } & Record<string, any>
  );
}
