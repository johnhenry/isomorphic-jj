/** How long a clone, fetch or push waits for the server (issue #244). */

import nodeHttp from 'http';
import nodeHttps from 'https';
import net from 'net';
import http from 'isomorphic-git/http/node';
import { patientHttp } from '../../../src/utils/patient-http.js';

const LIMIT = 500;
const client = patientHttp(http, LIMIT);
// TLS without a certificate.
const key = Buffer.from('0123456789abcdef');
const psk = { ciphers: 'PSK', minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' };
const tls = {
  ...psk,
  pskCallback: () => ({ psk: key, identity: 'test' }),
  checkServerIdentity: () => undefined,
};

let server;
const start = async (one) => {
  server = one;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `127.0.0.1:${server.address().port}`;
};
const sockets = new Set();
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  server?.closeAllConnections?.();
  if (server) await new Promise((resolve) => server.close(resolve));
  server = undefined;
});

const read = async (args, by = client) => {
  const { body } = await by.request(args);
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};
/** Answers after twice the time that a connection may take, in two parts. */
const answer = (_, response) => {
  setTimeout(() => response.write('a'), 2 * LIMIT);
  setTimeout(() => response.end('b'), 4 * LIMIT);
};

it('ends when TLS does not come to an end, and names the host and the limit', async () => {
  const host = await start(net.createServer((socket) => sockets.add(socket)));
  const began = Date.now();
  await expect(read({ url: `https://${host}/r.git` })).rejects.toMatchObject({
    message: `No connection to ${host} within 0.5 seconds`,
    code: 'ETIMEDOUT', // git.clone() makes NETWORK_ERROR of it
  });
  expect(Date.now() - began).toBeLessThan(10 * LIMIT);
});

it('ends when there is no answer to the connection', async () => {
  const lookup = () => {};
  await expect(
    read({ url: 'http://somewhere.example/r.git', fetchOptions: { lookup } })
  ).rejects.toThrow('No connection to somewhere.example within 0.5 seconds');
});

it('waits for an answer once there is a connection', async () => {
  const host = await start(nodeHttp.createServer(answer));
  expect(await read({ url: `http://${host}/` })).toBe('ab');
  expect(await read({ url: `http://${host}/` })).toBe('ab');
});

it('waits for an answer over TLS, also when the connection is used again', async () => {
  const host = await start(nodeHttps.createServer({ ...psk, pskCallback: () => key }, answer));
  const args = { url: `https://${host}/`, fetchOptions: tls };
  expect(await read(args)).toBe('ab');
  expect(await read(args)).toBe('ab');
});

it('holds after a redirect too', async () => {
  const mute = net.createServer((socket) => sockets.add(socket));
  await new Promise((resolve) => mute.listen(0, '127.0.0.1', resolve));
  const target = `127.0.0.1:${mute.address().port}`;
  const host = await start(
    nodeHttp.createServer((_, response) => {
      response.writeHead(302, { location: `https://${target}/` }).end();
    })
  );
  try {
    await expect(read({ url: `http://${host}/` })).rejects.toThrow(`No connection to ${target}`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => mute.close(resolve));
  }
});

it('can be shortened, and stopped, by the caller', async () => {
  const host = await start(nodeHttp.createServer(() => {}));
  const url = `http://${host}/`;
  const short = { request: (args) => http.request({ ...args, fetchOptions: { timeout: 200 } }) };
  await expect(read({ url }, patientHttp(short))).rejects.toThrow('timed out');

  const stop = new AbortController();
  const stopped = { request: (args) => http.request({ ...args, signal: stop.signal }) };
  setTimeout(() => stop.abort(), 200);
  await expect(read({ url }, patientHttp(stopped))).rejects.toMatchObject({ name: 'AbortError' });
});

it('leaves the requests of others alone', async () => {
  const host = await start(net.createServer((socket) => sockets.add(socket)));
  const pending = read({ url: `https://${host}/`, fetchOptions: { timeout: 4 * LIMIT } }, http);
  await expect(pending).rejects.toThrow('timed out');
});
