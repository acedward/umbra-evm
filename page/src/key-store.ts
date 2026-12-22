// Circuit files kept in the browser's Cache Storage across reloads, so a prover key is downloaded once per browser and
// contract build. One cache per build, named from its manifest SHA-256: a new build never reads another build's files,
// and the caches of other builds are deleted when the page starts. When the browser's storage is short, the least
// recently used files are dropped first; a file that still does not fit is kept in memory only. Without Cache Storage
// (a page served over plain http from another computer) nothing is stored.

export const CACHE_PREFIX = 'umbra-evm-zk-';
export const cacheName = (manifestSha256: string): string => `${CACHE_PREFIX}${manifestSha256}`;

/** The browser parts the store uses; the tests give their own. */
export interface StorageParts {
  /** Undefined: no Cache Storage, memory only. */
  caches: CacheStorage | undefined;
  estimate(): Promise<{ usage?: number; quota?: number }>;
  persist(): Promise<boolean>;
  persisted(): Promise<boolean>;
  /** Where the last use of each stored file is kept (a small JSON text). */
  record: { get(): string | null; set(text: string): void };
  now(): number;
}

const RECORD_KEY = 'umbra-evm:stored-circuit-files';

export function browserStorage(): StorageParts {
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
  const usable = typeof caches !== 'undefined' && globalThis.isSecureContext !== false && storage !== undefined;
  return {
    caches: usable ? caches : undefined,
    estimate: () => (storage ? storage.estimate() : Promise.resolve({})),
    persist: () => (storage?.persist ? storage.persist() : Promise.resolve(false)),
    persisted: () => (storage?.persisted ? storage.persisted() : Promise.resolve(false)),
    record: { get: () => localStorage.getItem(RECORD_KEY), set: (text) => localStorage.setItem(RECORD_KEY, text) },
    now: () => Date.now(),
  };
}

interface Entry {
  bytes: number;
  lastUse: number;
}

/** The stored files as the Settings card shows them. */
export interface StoredSummary {
  stored: boolean;
  files: number;
  bytes: number;
  /** What the browser says is still free for this page (bytes), when it says. */
  available?: number;
  persistent: boolean;
}

/** What storing a file came to. */
export type StoreResult =
  | { stored: true; bytes: number; dropped: string[]; persistent?: boolean }
  /** `fits` false: the file is larger than what the browser has free, even after dropping older files. */
  | { stored: false; fits: boolean; reason: string };

export class KeyStore {
  private persistAsked = false;

  constructor(private readonly parts: StorageParts = browserStorage()) {}

  get usable(): boolean {
    return this.parts.caches !== undefined;
  }

  private entries(): Record<string, Entry> {
    try {
      const parsed = JSON.parse(this.parts.record.get() ?? '{}') as unknown;
      return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, Entry>) : {};
    } catch {
      return {};
    }
  }

  private save(entries: Record<string, Entry>): void {
    this.parts.record.set(JSON.stringify(entries));
  }

  private static key(manifest: string, path: string): string {
    return `${cacheName(manifest)} ${path}`;
  }

  private static request(path: string): string {
    // Cache Storage keys are requests; a fixed origin keeps them independent of the page's own address.
    return `https://zk.invalid/${path}`;
  }

  /** Deletes the caches of builds other than `current` (manifest SHA-256s) and their records. Returns their names. */
  async pruneBuilds(current: string[]): Promise<string[]> {
    const c = this.parts.caches;
    if (!c) return [];
    const keep = new Set(current.map(cacheName));
    const old = (await c.keys()).filter((n) => n.startsWith(CACHE_PREFIX) && !keep.has(n));
    for (const name of old) await c.delete(name);
    const entries = this.entries();
    for (const k of Object.keys(entries)) if (!keep.has(k.split(' ')[0]!)) delete entries[k];
    this.save(entries);
    return old;
  }

  /** The stored file, marked as used now; undefined when it is not stored. */
  async match(manifest: string, path: string): Promise<Response | undefined> {
    const c = this.parts.caches;
    if (!c) return undefined;
    const res = await (await c.open(cacheName(manifest))).match(KeyStore.request(path));
    const entries = this.entries();
    const key = KeyStore.key(manifest, path);
    if (!res) {
      if (entries[key]) {
        delete entries[key];
        this.save(entries);
      }
      return undefined;
    }
    entries[key] = { bytes: entries[key]?.bytes ?? Number(res.headers.get('content-length') ?? 0), lastUse: this.parts.now() };
    this.save(entries);
    return res;
  }

  /**
   * Stores `body` (`bytes` long) as the file, after making room: least recently used files are dropped until it fits
   * in what the browser has free. Nothing is stored when it cannot fit or the body fails (a cut download); the body is
   * then cancelled, so it is not kept in memory.
   */
  async put(manifest: string, path: string, body: ReadableStream<Uint8Array>, bytes: number): Promise<StoreResult> {
    const c = this.parts.caches;
    if (!c) {
      await body.cancel();
      return { stored: false, fits: false, reason: 'no browser storage on this page' };
    }
    const room = await this.room(bytes, KeyStore.key(manifest, path));
    if (!room.fits) {
      await body.cancel();
      return { stored: false, fits: false, reason: `${mib(bytes)} MiB do not fit in the browser's storage (${mib(room.available)} MiB free)` };
    }
    try {
      const cache = await c.open(cacheName(manifest));
      await cache.put(KeyStore.request(path), new Response(body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes) } }));
    } catch (e) {
      return { stored: false, fits: true, reason: e instanceof Error ? e.message : String(e) };
    }
    const entries = this.entries();
    entries[KeyStore.key(manifest, path)] = { bytes, lastUse: this.parts.now() };
    this.save(entries);
    let persistent: boolean | undefined;
    if (!this.persistAsked) {
      this.persistAsked = true;
      persistent = (await this.parts.persisted()) || (await this.parts.persist());
    }
    return { stored: true, bytes, dropped: room.dropped, ...(persistent === undefined ? {} : { persistent }) };
  }

  /** Drops least recently used files (never `keep`) until `bytes` fit in what the browser has free. */
  private async room(bytes: number, keep: string): Promise<{ fits: boolean; available: number; dropped: string[] }> {
    const { usage = 0, quota } = await this.parts.estimate();
    let available = quota === undefined ? Infinity : quota - usage;
    const dropped: string[] = [];
    const entries = this.entries();
    const oldestFirst = Object.entries(entries).filter(([k]) => k !== keep).sort(([, a], [, b]) => a.lastUse - b.lastUse);
    for (const [k, e] of oldestFirst) {
      if (available >= bytes) break;
      // Only what could make room is dropped: a file larger than the whole quota is never stored.
      if (quota !== undefined && bytes > quota) break;
      const [name, path] = k.split(' ') as [string, string];
      await (await this.parts.caches!.open(name)).delete(KeyStore.request(path));
      delete entries[k];
      available += e.bytes;
      dropped.push(path);
    }
    this.save(entries);
    return { fits: available >= bytes, available: Number.isFinite(available) ? available : 0, dropped };
  }

  /** Drops one stored file (one that failed its check, for example). */
  async delete(manifest: string, path: string): Promise<void> {
    const c = this.parts.caches;
    if (!c) return;
    await (await c.open(cacheName(manifest))).delete(KeyStore.request(path));
    const entries = this.entries();
    delete entries[KeyStore.key(manifest, path)];
    this.save(entries);
  }

  async summary(): Promise<StoredSummary> {
    const entries = Object.values(this.entries());
    const { usage, quota } = await this.parts.estimate();
    return {
      stored: this.usable,
      files: entries.length,
      bytes: entries.reduce((n, e) => n + e.bytes, 0),
      ...(quota === undefined ? {} : { available: quota - (usage ?? 0) }),
      persistent: this.usable ? await this.parts.persisted() : false,
    };
  }

  /** Deletes every stored circuit file of every build. */
  async clear(): Promise<void> {
    const c = this.parts.caches;
    if (c) for (const name of (await c.keys()).filter((n) => n.startsWith(CACHE_PREFIX))) await c.delete(name);
    this.save({});
  }
}

const mib = (bytes: number): string => (bytes / 2 ** 20).toFixed(0);
