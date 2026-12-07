// The circuit files of one contract from the page's host, for the user's proof server: one download of each file per
// proof, and a prover key's download shown while it arrives.
//
// midnight-js's proof provider asks for a circuit's files once for the proof server's `/check` and again for its
// `/prove`, and FetchZkConfigProvider keeps nothing; a prover key is up to 1.2 GB. The provider here keeps the files of
// the most recently used circuit, one circuit only (a different circuit replaces it), until the page is reloaded: one
// proof downloads each file once, and the next proof of the same circuit downloads nothing.

import { FetchZkConfigProvider } from '@midnight-ntwrk/midnight-js-fetch-zk-config-provider';
import type { ProverKey, VerifierKey, ZKIR } from '@midnight-ntwrk/midnight-js-types';
import { assertSafeName } from '@midnight-ntwrk/midnight-js-utils';

import { countedDownload, type DownloadHooks } from './download.ts';
import { logCall, type LogEntry } from './log.ts';

type Part = 'prover' | 'verifier' | 'zkir';

/** A FetchZkConfigProvider that keeps the files of the most recently used circuit. */
export class OneCircuitZkConfigProvider extends FetchZkConfigProvider<string> {
  private kept?: { circuitId: string; parts: Map<Part, Promise<unknown>> };

  override getProverKey(circuitId: string): Promise<ProverKey> {
    return this.keep(circuitId, 'prover', () => super.getProverKey(circuitId));
  }

  override getVerifierKey(circuitId: string): Promise<VerifierKey> {
    return this.keep(circuitId, 'verifier', () => super.getVerifierKey(circuitId));
  }

  override getZKIR(circuitId: string): Promise<ZKIR> {
    return this.keep(circuitId, 'zkir', () => super.getZKIR(circuitId));
  }

  /** The circuit's file, shared while it loads and after; a failed load is not kept, so a later call tries again. */
  private keep<T>(circuitId: string, part: Part, load: () => Promise<T>): Promise<T> {
    // A name this provider never fetches (a protocol circuit, such as midnight/zswap/spend) leaves the kept one alone.
    try {
      assertSafeName(circuitId, 'circuitId');
    } catch {
      return load();
    }
    if (this.kept?.circuitId !== circuitId) this.kept = { circuitId, parts: new Map() };
    const parts = this.kept.parts;
    const known = parts.get(part) as Promise<T> | undefined;
    if (known) return known;
    const loading = load();
    parts.set(part, loading);
    loading.catch(() => {
      if (parts.get(part) === loading) parts.delete(part);
    });
    return loading;
  }
}

export interface HostZkOptions {
  /** For each prover-key download: what the running operation is told (its proof step's status). */
  hooks?: () => DownloadHooks;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** The activity-log line of a prover-key download. */
  log?: (what: string) => LogEntry;
}

/**
 * The page's provider of one contract's circuit files at `base` (the page host's `/zk/<kind>`), whose manifest must
 * have the SHA-256 `expectedManifestHash`. A prover key's download is logged and counted as it arrives.
 */
export function hostZkConfigProvider(base: string, expectedManifestHash: string, options: HostZkOptions = {}): OneCircuitZkConfigProvider {
  // cross-fetch's browser fetch must be called on the window, not as the provider's method.
  const fetchOnce = options.fetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
  const log = options.log ?? ((what: string) => logCall('proof', what));
  const prefix = new URL(base.endsWith('/') ? base : `${base}/`).pathname;
  return new OneCircuitZkConfigProvider(base, {
    expectedManifestHash,
    fetchFunc: ((url: string, init?: RequestInit) => {
      const path = new URL(String(url)).pathname.slice(prefix.length);
      if (!/^keys\/.*\.prover$/.test(path)) return fetchOnce(url, init);
      return countedDownload(() => fetchOnce(url, init), log(`page host · GET ${path}`), options.hooks?.());
    }) as never,
  } as never);
}
