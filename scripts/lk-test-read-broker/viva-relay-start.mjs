import { once } from 'node:events';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { VIVA_TOKEN_SOCKET, createNodeRedTokenReader, createVivaTokenRelay, matchesRelaySocket } from './viva-token.mjs';

async function start() {
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  if (!credentials || !isAbsolute(credentials) || process.env.LISTEN_PID !== String(process.pid)
    || process.env.LISTEN_FDS !== '1' || process.env.LISTEN_FDNAMES !== 'lk-test-viva-token'
    || process.env.NODE_DEBUG || process.env.NODE_DEBUG_NATIVE) {
    throw new Error('INVALID_RELAY_CONFIGURATION');
  }
  const [fdLink, unixSockets, socket, directory] = await Promise.all([
    readlink('/proc/self/fd/3'), readFile('/proc/net/unix', 'utf8'),
    lstat(VIVA_TOKEN_SOCKET), lstat(dirname(VIVA_TOKEN_SOCKET))
  ]);
  if (!matchesRelaySocket(fdLink, unixSockets) || !socket.isSocket() || !directory.isDirectory()
    || socket.uid !== 0 || directory.uid !== 0 || socket.gid !== directory.gid
    || (socket.mode & 0o777) !== 0o660 || (directory.mode & 0o777) !== 0o750) {
    throw new Error('INVALID_RELAY_SOCKET');
  }
  const contextToken = (await readFile(join(credentials, 'node-red-context-reader'), 'utf8')).trim();
  const server = createVivaTokenRelay({ readToken: createNodeRedTokenReader({ contextToken }) });
  const listening = once(server, 'listening');
  server.listen({ fd: 3 });
  await listening;
  // Reject IPv4/IPv6 even if a socket unit were mistakenly configured for TCP.
  const address = server.address();
  if (address !== null && typeof address !== 'string') {
    server.close();
    throw new Error('INVALID_RELAY_SOCKET');
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}

start().catch(() => {
  process.stderr.write('LK_TEST_VIVA_RELAY_START_FAILED\n');
  process.exitCode = 1;
});
