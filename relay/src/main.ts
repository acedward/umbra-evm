// Entry point. The configuration is read (and the bind address checked) before anything else; the indexer counter is
// installed before the wallet SDK is loaded, so every indexer request the SDK makes is counted.

import { ConfigError, loadConfig, originOf, type RelayConfig } from './config.ts';
import { policyStatus } from './fee-policy.ts';
import { installIndexerCounter } from './indexer-counter.ts';
import { errorText, log } from './log.ts';

let cfg: RelayConfig;
try {
  cfg = loadConfig();
} catch (e) {
  log('error', 'configuration refused', { error: e instanceof ConfigError ? e.message : errorText(e) });
  process.exit(2);
}

installIndexerCounter(cfg.indexerHttpUrl, cfg.indexerWsUrl);
const { RelayWallet } = await import('./wallet.ts');
const { startServer } = await import('./server.ts');

process.on('unhandledRejection', (e) => log('error', 'unhandled rejection', { error: errorText(e) }));

log('info', 'starting', {
  networkId: cfg.networkId,
  node: originOf(cfg.nodeWsUrl),
  indexer: originOf(cfg.indexerHttpUrl),
  proofServer: originOf(cfg.proofServerUrl),
  stateDir: cfg.stateDir,
  tokenRequired: cfg.token !== undefined,
  corsOrigins: cfg.corsOrigins,
  txTtlMs: cfg.txTtlMs,
  dustWaitMs: cfg.dustWaitMs,
  feePolicy: policyStatus(cfg.feePolicy),
});

const wallet = await RelayWallet.open(cfg);
cfg.seed.fill(0);
const server = await startServer(cfg, wallet);

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log('info', 'stopping', { signal });
  await server.close().catch(() => undefined);
  await wallet.close().catch((e) => log('warn', 'wallet close failed', { error: errorText(e) }));
  log('info', 'stopped');
  process.exit(0);
}
process.on('SIGINT', () => void stop('SIGINT'));
process.on('SIGTERM', () => void stop('SIGTERM'));
