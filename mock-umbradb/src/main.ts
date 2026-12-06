// Starts the mock UmbraDB. Environment:
//   MOCK_UMBRADB_HOST         loopback address to listen on (127.0.0.1, ::1 or localhost); default 127.0.0.1
//   MOCK_UMBRADB_PORT         port; default 0 (a free port chosen by the system)
//   MOCK_UMBRADB_CORS_ORIGIN  Access-Control-Allow-Origin for the page; default *

import { startMock } from './http.ts';
import { CHAIN_ID_HEX } from './network.ts';

const port = Number(process.env.MOCK_UMBRADB_PORT ?? '0');
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('MOCK_UMBRADB_PORT must be a port number');
  process.exit(2);
}

const mock = await startMock({
  host: process.env.MOCK_UMBRADB_HOST ?? '127.0.0.1',
  port,
  corsOrigin: process.env.MOCK_UMBRADB_CORS_ORIGIN ?? '*',
  log: (line) => console.log(line),
  now: Date.now,
});

console.log(`mock-umbradb listening on ${mock.url} (chain id ${CHAIN_ID_HEX}); JSON-RPC at ${mock.url}/?api-key=<key>`);
console.log('mock-only: amounts come from POST /mock/amounts; this service reads no chain');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void mock.close().then(() => process.exit(0));
  });
}
