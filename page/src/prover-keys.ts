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

import { zkFetch, type ZkFetchOptions } from './zk-fetch.ts';

type Part = 'prover' | 'verifier' | 'zkir';

/** The path of a circuit's file inside its build. */
const partPath = (circuitId: string, part: Part): string =>
  part === 'prover' ? `keys/${circuitId}.prover` : part === 'verifier' ? `keys/${circuitId}.verifier` : `zkir/${circuitId}.bzkir`;

/** A FetchZkConfigProvider that keeps the files of the most recently used circuit. */
export class OneCircuitZkConfigProvider extends FetchZkConfigProvider<string> {
  private kept?: { circuitId: string; parts: Map<Part, Promise<unknown>> };
  /** Told the path of a file whose load failed (it failed its check, for example). */
  onFailedFile?: (path: string) => void;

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
      this.onFailedFile?.(partPath(circuitId, part));
    });
    return loading;
  }
}

export type HostZkOptions = Omit<ZkFetchOptions, 'base' | 'manifestSha256'>;

/**
 * The page's provider of one contract build's circuit files at `base` (the page host's `/zk/<kind>`), whose manifest
 * must have the SHA-256 `expectedManifestHash`: kept in memory for the last circuit used, and in the browser's storage
 * (`options.store`) across reloads; a stored file that fails to load is dropped, so the next proof downloads it again.
 */
export function hostZkConfigProvider(base: string, expectedManifestHash: string, options: HostZkOptions = {}): OneCircuitZkConfigProvider {
  const provider = new OneCircuitZkConfigProvider(base, {
    expectedManifestHash,
    fetchFunc: zkFetch({ ...options, base, manifestSha256: expectedManifestHash }) as never,
  } as never);
  const store = options.store;
  if (store?.usable) provider.onFailedFile = (path) => void store.delete(expectedManifestHash, path).catch(() => {});
  return provider;
}
