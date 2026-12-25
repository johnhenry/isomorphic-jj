/**
 * Checks for the options object of public methods (issue #72).
 *
 * Most methods act on the working copy when no change is named. Without these
 * checks a call that named the change in a way the method did not understand
 * (`abandon(id)`, `abandon({ id })`) also acted on the working copy.
 */

/**
 * @param {string} message
 * @returns {TypeError & { code: string }}
 */
function argumentError(message) {
  return Object.assign(new TypeError(message), { code: 'INVALID_ARGUMENT' });
}

/** @param {any} value */
function kindOf(value) {
  if (value === null) return 'null';
  if (value === '') return 'an empty string';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

/**
 * Return `args` as an options object, or throw a TypeError.
 *
 * @param {string} method - Name for the message, e.g. `bookmark.set`
 * @param {any} args - What the caller passed
 * @param {Object} [rules]
 * @param {string} [rules.string] - The key that a string stands for. Without
 *   it, a string is rejected.
 * @param {string[]} [rules.targets] - The keys that name the change to act on
 * @param {string[]} [rules.options] - The other keys the method takes. When
 *   given, an unknown key throws unless a target was named as well: the method
 *   would otherwise act on its default.
 * @param {boolean} [rules.needsValue] - Throw for a target key that is present
 *   but undefined, null or empty, e.g. `{ changeId: change.id }`. For methods
 *   that rewrite or destroy the change they act on.
 * @returns {Record<string, any>}
 */
export function readOptions(method, args, rules = {}) {
  const { string, targets = [], options, needsValue = false } = rules;

  if (args === undefined) return {};
  if (string && typeof args === 'string' && args !== '') return { [string]: args };
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw argumentError(
      `${method}() takes ${string ? 'a change ID or ' : ''}an options object, got ${kindOf(args)}`
    );
  }

  if (needsValue) {
    for (const key of targets) {
      if (key in args && !args[key]) {
        throw argumentError(
          `${method}() got ${args[key] === undefined ? 'undefined' : kindOf(args[key])} for "${key}". ` +
            'Leave the key out to use the default'
        );
      }
    }
  }

  if (options && !targets.some((key) => args[key])) {
    const known = [...targets, ...options];
    const unknown = Object.keys(args).find((key) => !known.includes(key));
    if (unknown !== undefined) {
      throw argumentError(
        `${method}() does not take "${unknown}". It takes ${known.join(', ') || 'no options'}`
      );
    }
  }

  return args;
}
