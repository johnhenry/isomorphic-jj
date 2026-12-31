/** How long a server may send nothing, in milliseconds. */
const SILENCE = 5 * 60 * 1000;

/** How long it may take until there is a connection, with TLS, in milliseconds. */
const CONNECTING = 30 * 1000;

/** The limit of the call that makes a request. Only in Node.js. @type {any} */
let limits;

/**
 * End `request` when its connection does not stand in time.
 *
 * @param {any} request - A ClientRequest of Node
 * @param {number} limit
 */
function watch(request, limit) {
  request.once('socket', (/** @type {any} */ socket) => {
    const isTLS = Boolean(socket.encrypted);
    // One that was used before is ready.
    if (!socket.connecting && !(isTLS && socket.secureConnecting)) return;
    const timer = setTimeout(() => {
      const host = request.getHeader('host') ?? request.host;
      const message = `No connection to ${host} within ${limit / 1000} seconds`;
      // The code that the system uses when it gives up first.
      request.destroy(Object.assign(new Error(message), { code: 'ETIMEDOUT' }));
    }, limit);
    socket.once(isTLS ? 'secureConnect' : 'connect', () => clearTimeout(timer));
    socket.once('close', () => clearTimeout(timer));
  });
}

/** HTTP clients do not hand out their requests, and the agent can be one of the user. */
function listen() {
  const node = globalThis.process?.getBuiltinModule;
  const hooks = node?.('async_hooks');
  const channels = node?.('diagnostics_channel');
  if (!hooks?.AsyncLocalStorage || !channels?.subscribe) return null;
  const storage = new hooks.AsyncLocalStorage();
  channels.subscribe('http.client.request.created', (/** @type {any} */ { request }) => {
    const limit = storage.getStore();
    if (limit) watch(request, limit);
  });
  return storage;
}

/**
 * Node ends a request when nothing comes for five seconds, which is the default of its agent.
 * A server can need longer before it answers, for a large repository or a hook, and Git itself
 * has no such limit (issue #244). Until there is a connection, 30 seconds are enough.
 *
 * @param {any} http - The HTTP client of the caller, whose own `fetchOptions` come first
 * @param {number} [connecting]
 * @returns {any} The same with more patience. `fetch()` ignores the options
 */
export function patientHttp(http, connecting = CONNECTING) {
  if (typeof http?.request !== 'function') return http;
  return {
    ...http,
    request: (/** @type {any} */ args) => {
      const all = { ...args, fetchOptions: { timeout: SILENCE, ...args.fetchOptions } };
      limits ??= listen() ?? { run: (/** @type {any} */ _, /** @type {any} */ call) => call() };
      return limits.run(connecting, () => http.request(all));
    },
  };
}
