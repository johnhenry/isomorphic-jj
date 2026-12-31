/**
 * OperationLog - Manages the append-only operation log
 *
 * Records all repository mutations for complete undo/redo and time-travel.
 */

import { JJError } from '../utils/errors.js';
import { generateOperationId } from '../utils/id-generation.js';

const LOG_PATH = 'repo/op_log/oplog.jsonl';

/**
 * How the operations are described that leave the working copy where it is, and that recorded it
 * from memory up to 2.5.0. Every other process could have moved it by then (issue #245).
 */
export const STAYS =
  /^(bookmark|tag|git (remote|fetch|push)|abandon operation|mark conflict|\w+ (\d+ stale )?workspace) ?/;

/** Those that can move it, and always knew where it was. undo() and redo() too. */
export const MOVES =
  /^(new change|commit change|edit change|abandon change|squash|restore to operation|follow Git HEAD|initialize|git clone)/;

export class OperationLog {
  /**
   * @param {Storage} storage - Storage manager instance
   */
  constructor(storage) {
    this.storage = storage;
    /** @type {any[]} */
    this.operations = [];
    this.headOperationId = null;
    /** Of the file that `operations` is from. @type {string|null} */
    this.version = null;
    /** Those that named an older one as their parent, see load(). @type {Set<string>} */
    this.relinked = new Set();
  }

  /**
   * Initialize empty operation log
   */
  async init() {
    this.operations = [];
    this.headOperationId = null;

    await this.storage.write(LOG_PATH, '');
  }

  /**
   * Load operation log from storage
   */
  async load() {
    const version = await this.storage.versionOf(LOG_PATH);
    const lines = await this.storage.readLines(LOG_PATH);

    // Each one follows the one before it. Up to 2.5.0, one could name an older parent when
    // another process had added operations, and undo() took back all of those too (issue #238).
    lines.forEach((/** @type {any} */ operation, /** @type {number} */ i) => {
      const parents = i > 0 ? [lines[i - 1].id] : [];
      if (operation.parents?.[0] !== parents[0]) this.relinked.add(operation.id);
      operation.parents = parents;
    });

    this.correct(lines);
    this.operations = lines;
    this.headOperationId = lines.length > 0 ? lines[lines.length - 1].id : null;
    this.version = version;
  }

  /**
   * Up to 2.5.0, some operations recorded an older working copy, when another process had moved
   * it (issue #245). It is the one of the operation before then.
   *
   * @param {any[]} lines
   */
  correct(lines) {
    // One that was abandoned may have moved it, so nothing before that is sure.
    const abandoned = lines.map((op) => Boolean(op.metadata?.abandonedOperation)).lastIndexOf(true);
    const earlier = new Set();
    /** Where it is, if that is sure. @type {string|undefined} */
    let known;
    lines.forEach(({ view, description, eventType }, i) => {
      if (!view) return;
      const isSure = i > abandoned && (eventType || MOVES.test(description));
      if (!isSure && view.workingCopy !== known) {
        const isOld = known && STAYS.test(description) && earlier.has(view.workingCopy);
        if (isOld) view.workingCopy = known;
        // A merge() by an instance that knew an older one moved it back there, but only when it
        // added files. So nobody can tell until the next one that is sure.
        else known = undefined;
      }
      if (isSure) known = view.workingCopy;
      earlier.add(view.workingCopy);
    });
  }

  /**
   * Load the log again when it is not the one in memory any more.
   */
  async refresh() {
    const version = await this.storage.versionOf(LOG_PATH);
    if (!version || version !== this.version) await this.load();
  }

  /**
   * Record a new operation
   *
   * @param {Record<string, any>} operation - Operation to record (without id)
   * @returns {Promise<Record<string, any>>} Recorded operation with id
   */
  async recordOperation(operation) {
    // Another process can have added some. The parent of the new one is the last one there.
    await this.refresh();

    // Set parent to current head
    if (this.headOperationId) {
      operation.parents = [this.headOperationId];
    } else {
      operation.parents = operation.parents || [];
    }

    // `view.hiddenChanges` (written by operations.restore()) is part of the
    // view, so it persists across later operations. undo()/redo()/restore()
    // set it explicitly (their view is a snapshot of another operation);
    // every other operation carries the current head's value forward.
    if (
      this.headOperationId &&
      operation.view &&
      !('hiddenChanges' in operation.view) &&
      operation.eventType !== 'undo' &&
      operation.eventType !== 'redo'
    ) {
      const headOp = this.operations.find((op) => op.id === this.headOperationId);
      const inherited = headOp.view && headOp.view.hiddenChanges;
      if (inherited && inherited.length > 0) {
        operation.view = { ...operation.view, hiddenChanges: inherited };
      }
    }

    // Generate operation ID
    const id = await generateOperationId(operation);
    const fullOperation = {
      id,
      ...operation,
    };

    // Append to log
    const line = JSON.stringify(fullOperation);
    await this.storage.appendLine(LOG_PATH, line);
    this.version = await this.storage.versionOf(LOG_PATH);

    // Update in-memory state
    this.operations.push(fullOperation);
    this.headOperationId = id;

    return fullOperation;
  }

  /**
   * Get all operations
   *
   * @returns {Promise<Array<any>>} Array of all operations (chronological order)
   */
  async list() {
    await this.refresh();

    return this.operations;
  }

  /**
   * Get the head (latest) operation
   *
   * @returns {Promise<Object|null>} Latest operation or null if log is empty
   */
  async getHeadOperation() {
    await this.refresh();

    return this.operations.length > 0 ? this.operations[this.operations.length - 1] : null;
  }

  /**
   * Undo the last operation
   *
   * Returns the view from the previous operation, allowing the caller
   * to restore repository state.
   *
   * @returns {Promise<Object>} View from previous operation
   */
  async undo() {
    await this.refresh();

    if (this.operations.length === 0) {
      throw new JJError('NO_OPERATIONS_TO_UNDO', 'No operations to undo', {
        suggestion: 'Cannot undo when operation log is empty',
      });
    }

    // Get the previous operation (before current head)
    if (this.operations.length === 1) {
      // Special case: undoing the first operation returns its view
      return this.operations[0].view;
    }

    // Return view from parent operation
    const currentHead = this.operations[this.operations.length - 1];
    const parentId = currentHead.parents[0];

    // Find parent operation
    const parentOp = this.operations.find((op) => op.id === parentId);

    if (!parentOp) {
      // If parent not found, return view from operation before current
      return this.operations[this.operations.length - 2].view;
    }

    return parentOp.view;
  }

  /**
   * Get snapshot (view) at a specific operation
   *
   * @param {string} operationId - Operation ID
   * @returns {Promise<Object>} View from that operation
   */
  async getSnapshotAt(operationId) {
    await this.refresh();

    const operation = this.operations.find((op) => op.id === operationId);

    if (!operation) {
      throw new JJError('OPERATION_NOT_FOUND', `Operation ${operationId} not found`, {
        operationId,
        suggestion: 'Check operation ID or use list() to see available operations',
      });
    }

    return operation.view;
  }

  /**
   * Get operation by ID
   *
   * @param {string} operationId - Operation ID
   * @returns {Promise<Object|null>} Operation or null if not found
   */
  async getOperation(operationId) {
    await this.refresh();

    return this.operations.find((op) => op.id === operationId) || null;
  }

  /**
   * Abandon an operation (remove from log)
   *
   * This is an advanced operation that removes an operation from the log.
   * Children of the abandoned operation are relinked to the abandoned operation's parent.
   *
   * @param {string} operationId - Operation ID to abandon
   * @returns {Promise<Object>} Result with abandoned operation and relinked children
   */
  async abandon(operationId) {
    await this.refresh();

    // Validate operationId
    if (!operationId) {
      throw new JJError('INVALID_ARGUMENT', 'Missing operation ID', {
        suggestion: 'Provide an operation ID to abandon',
      });
    }

    // Find the operation
    const opIndex = this.operations.findIndex((op) => op.id === operationId);
    if (opIndex === -1) {
      throw new JJError('OPERATION_NOT_FOUND', `Operation ${operationId} not found`, {
        operationId,
        suggestion: 'Use operations.list() to see available operations',
      });
    }

    const operation = this.operations[opIndex];

    // Cannot abandon the only operation
    if (this.operations.length === 1) {
      throw new JJError('CANNOT_ABANDON', 'Cannot abandon the only operation in the log', {
        suggestion: 'The operation log must contain at least one operation',
      });
    }

    // Find children (operations that reference this as a parent)
    const children = this.operations.filter((op) => op.parents && op.parents.includes(operationId));

    // Get the parent of the operation being abandoned (may be undefined for root)
    const grandparentId =
      operation.parents && operation.parents.length > 0 ? operation.parents[0] : undefined;

    // Relink children to grandparent
    const relinkedChildren = [];
    for (const child of children) {
      // Replace references to abandoned operation with grandparent
      const oldParents = [...child.parents];
      child.parents = child.parents
        .map((/** @type {any} */ p) => (p === operationId ? grandparentId : p))
        .filter(Boolean); // Remove undefined if there was no grandparent

      // If there was no grandparent, the child becomes a root operation
      if (!grandparentId && child.parents.length === 0) {
        child.parents = [];
      }

      relinkedChildren.push({
        operationId: child.id,
        oldParents,
        newParents: child.parents,
      });
    }

    // Remove from array
    this.operations.splice(opIndex, 1);

    // Update head if we abandoned the head operation
    if (this.headOperationId === operationId) {
      this.headOperationId =
        this.operations.length > 0 ? this.operations[this.operations.length - 1].id : null;
    }

    // Rewrite JSONL file
    const content =
      this.operations.map((op) => JSON.stringify(op)).join('\n') +
      (this.operations.length > 0 ? '\n' : '');
    await this.storage.write(LOG_PATH, content);
    this.version = await this.storage.versionOf(LOG_PATH);

    return {
      abandoned: operation,
      relinkedChildren,
      newHead: this.headOperationId,
    };
  }
}
