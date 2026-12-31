/** How long a server may send nothing, in milliseconds. */
const SILENCE = 5 * 60 * 1000;

/**
 * Node ends a request when nothing comes for five seconds, which is the default of its agent.
 * A server can need longer before it answers, for a large repository or a hook, and Git itself
 * has no such limit (issue #244).
 *
 * @param {any} http - The HTTP client of the caller, whose own `fetchOptions` come first
 * @returns {any} The same with more patience. `fetch()` ignores the option
 */
export function patientHttp(http) {
  if (typeof http?.request !== 'function') return http;
  return {
    ...http,
    request: (/** @type {any} */ args) =>
      http.request({ ...args, fetchOptions: { timeout: SILENCE, ...args.fetchOptions } }),
  };
}
