// How the page fetches one contract build's circuit files from its host: a file kept in the browser's storage
// (key-store.ts) is served from there; otherwise it is downloaded, and stored while it arrives. A prover key's download
// is counted and logged (download.ts). The manifest is always fetched from the host: the provider checks every file
// against it, whichever way the file came.

import { countedDownload, type DownloadHooks } from './download.ts';
import type { KeyStore } from './key-store.ts';
import { logCall, type LogEntry } from './log.ts';

export interface ZkFetchOptions {
  /** The build's files on the page host, e.g. `<origin>/zk/cft`. */
  base: string;
  /** The SHA-256 of the build's manifest: the name of its stored files. */
  manifestSha256: string;
  /** Undefined or not usable: memory only. */
  store?: KeyStore;
  /** For each prover-key download: what the running operation is told (its proof step's status). */
  hooks?: () => DownloadHooks;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** An activity-log line. */
  log?: (what: string) => LogEntry;
}

const mib = (bytes: number): string => (bytes / 2 ** 20).toFixed(0);

/** The file's path inside the build (`keys/transfer.prover`), for a URL under `base`. */
export function filePath(base: string, url: string): string {
  const prefix = new URL(base.endsWith('/') ? base : `${base}/`).pathname;
  return new URL(String(url)).pathname.slice(prefix.length);
}

/** The fetch function the build's circuit-file provider uses. */
export function zkFetch(options: ZkFetchOptions): (url: string, init?: RequestInit) => Promise<Response> {
  // cross-fetch's browser fetch must be called on the window, not as the provider's method.
  const fetchOnce = options.fetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
  const log = options.log ?? ((what: string) => logCall('proof', what));
  const store = options.store?.usable ? options.store : undefined;
  return async (url, init) => {
    const path = filePath(options.base, url);
    const prover = /^keys\/.*\.prover$/.test(path);
    const kept = /^(?:keys\/.*\.(?:prover|verifier)|zkir\/.*\.bzkir)$/.test(path);
    if (!kept) return fetchOnce(url, init);
    const stored = store ? await store.match(options.manifestSha256, path).catch(() => undefined) : undefined;
    if (stored) {
      if (prover) log(`browser storage · GET ${path}`).done(`from browser storage · ${mib(Number(stored.headers.get('content-length') ?? 0))} MiB`);
      return stored;
    }
    const res = prover ? await countedDownload(() => fetchOnce(url, init), log(`page host · GET ${path}`), options.hooks?.()) : await fetchOnce(url, init);
    if (!store || !res.ok || res.body === null) return res;
    const length = Number(res.headers.get('content-length'));
    if (!Number.isSafeInteger(length) || length <= 0 || res.headers.get('content-encoding') !== null) return res;
    // One branch for the provider, one for the browser's storage; a cut download stores nothing.
    const [forProvider, forStore] = res.body.tee();
    void store.put(options.manifestSha256, path, forStore, length).then((r) => {
      if (!prover) return;
      if (r.stored) {
        const extra = [r.dropped.length ? `dropped ${r.dropped.join(', ')}` : '', r.persistent === undefined ? '' : `persistent: ${r.persistent ? 'yes' : 'no'}`].filter(Boolean).join(' · ');
        log(`browser storage · PUT ${path}`).done(`stored · ${mib(r.bytes)} MiB${extra ? ` · ${extra}` : ''}`);
      } else log(`browser storage · PUT ${path}`).done(`${r.fits ? 'not stored' : 'kept in memory only'}: ${r.reason}`);
    });
    return new Response(forProvider, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}
