// Starts the page's host. Settings (environment):
//   PASSPORT_DIR                        the Passport build (circuit files under contract/contracts/managed/account)
//   CFT_DIR                             the UmbraCft build (circuit files under contract/managed); without it the
//                                       page cannot deploy or use a confidential token
//   PAGE_HOST_PORT                      default 8080
//   PAGE_HOST_ADDRESS                   a loopback address, default 127.0.0.1
//   PAGE_HOST_PUBLIC_ORIGIN             the https origin a TLS reverse proxy serves the page at, e.g.
//                                       https://preprod.evm-demo.umbradb.com; its Host and Origin are accepted as the
//                                       host's own
//   PAGE_HOST_DIST                      the built page, default page/dist
//   PAGE_HOST_INDEXER_HTTP              upstream GraphQL URL, default Blockfrost's Midnight Preprod endpoint
//   PAGE_HOST_INDEXER_WS                upstream subscription URL, default the HTTP URL as ws(s) plus /ws
//   PAGE_HOST_BLOCKFROST_PROJECT_ID     the host's Blockfrost project id (optional for an indexer without a key), or
//   PAGE_HOST_SECRETS_ENV_FILE          an env file holding PAGE_HOST_BLOCKFROST_PROJECT_ID
//   PAGE_HOST_PROOF_SERVER              the site's values for the page's settings, at /host/config: the user's proof
//   PAGE_HOST_RELAY                     server and the relay (http or https URLs), and the Midnight network id; each
//   PAGE_HOST_NETWORK                   optional. The page uses them unless the user changes them in its Settings
//   PAGE_HOST_UMBRADB_URL               an UmbraDB base URL; the host forwards its holdings, EVM JSON-RPC session and chain routes under /umbradb/
//   PAGE_HOST_TEE_ATTESTATION_URL       an UmbraDB in a Veritee TEE instead (all four, or none): its attestation host,
//   PAGE_HOST_TEE_WARDEN_URL            the Warden it is registered with, its application id (SHA-256 of the
//   PAGE_HOST_TEE_APPLICATION_ID        temenos_app_key) and its registration id. The page checks the hardware; the
//   PAGE_HOST_TEE_REGISTRATION_ID       Warden reads the registry and checks the software. The host relays under /tee/

import { setDefaultResultOrder } from 'node:dns';
import { ConfigError, loadConfig } from './config.ts';
import { createPageHost, listen } from './server.ts';

// IPv4 first: a host whose IPv6 address changes would otherwise stall upstream connections.
setDefaultResultOrder('ipv4first');

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(e instanceof ConfigError ? `page host: ${e.message}` : 'page host: cannot read its settings');
  process.exit(2);
}
const host = createPageHost(config);
await listen(host, config);
console.log(`page host: ${host.origin()}${config.publicOrigin ? ` as ${config.publicOrigin.origin}` : ''} (indexer ${config.indexerHttp.origin}${config.indexerHttp.pathname}, project id ${config.projectId ? 'set' : 'not set'}, token circuits ${config.cftCircuitDir ? 'served' : 'not served'}, UmbraDB ${config.umbradbUrl ? config.umbradbUrl.origin + config.umbradbUrl.pathname : config.tee ? `attested at ${config.tee.attestationUrl.origin}` : 'none'}, page settings ${Object.keys(config.pageSettings).join(', ') || 'none'})`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void host.close().then(() => process.exit(0)));
}
