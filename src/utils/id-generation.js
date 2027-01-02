/**
 * ID Generation utilities for isomorphic-jj
 *
 * Generates stable change IDs and operation IDs using cryptographically secure random values.
 */

/**
 * Generate `byteLength` cryptographically random bytes as a lowercase hex string.
 *
 * Uses the standard Web Crypto API (`crypto.getRandomValues`), available as
 * a global in both Node.js (18.14+) and every browser — unlike Node's
 * `crypto.randomBytes`, which requires `import 'crypto'` and does not exist
 * in a browser bundle (see issue #28).
 *
 * @param {number} byteLength - Number of random bytes to generate
 * @returns {string} `byteLength * 2`-character lowercase hex string
 */
export function randomHex(byteLength) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generate a stable change ID
 *
 * Uses 128-bit cryptographically random value encoded as 32-character hex string.
 * Collision probability is negligible (2^128 space).
 *
 * @returns {string} 32-character lowercase hex string
 */
export function generateChangeId() {
  return randomHex(16);
}

/**
 * A change ID for a commit from Git, the same one in every clone. `jj` takes this one too for a
 * commit that names none itself: the last 16 bytes of its ID, with the bits in reverse order.
 *
 * @param {string} commitId
 * @returns {string} 32-character lowercase hex string
 */
export function changeIdOfCommit(commitId) {
  const bits = [...commitId.slice(8)].map((digit) => parseInt(digit, 16).toString(2));
  const reversed = bits.map((four) => [...four.padStart(4, '0')].reverse().join(''));
  return reversed
    .reverse()
    .map((four) => parseInt(four, 2).toString(16))
    .join('');
}

/**
 * Generate an operation ID from operation content
 *
 * Uses SHA-256 hash of operation content for integrity verification.
 *
 * @param {Object.<string, any>} operation - Operation data
 * @returns {Promise<string>} 64-character lowercase hex string (SHA-256)
 */
export async function generateOperationId(operation) {
  const content = JSON.stringify({
    timestamp: operation.timestamp,
    user: operation.user,
    description: operation.description,
    parents: operation.parents,
    view: operation.view,
  });

  const encoder = new TextEncoder();
  const data = encoder.encode(content);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generate a generic ID with optional prefix
 *
 * @param {string} prefix - Optional prefix (e.g., 'conflict', 'bookmark')
 * @returns {string} ID string
 */
export function generateId(prefix = '') {
  const id = randomHex(16);
  return prefix ? `${prefix}-${id}` : id;
}
