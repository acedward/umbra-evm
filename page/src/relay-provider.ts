// midnight-js's wallet and submission providers, backed by the relay's two steps: `/balance` and `/submit`.
//
// Browser-safe: `fetch` only, no Node imports, no dependency. The page and the Node test scripts use it the same way.
// It does not import midnight-js or the ledger: the caller passes the ledger's own deserializer for finalized
// transactions and wraps the results with midnight-js 5.0.1's ledger-9 providers:
//
//   import * as ledger from '@midnightntwrk/ledger-v9';
//   import { createLedger9MidnightProvider, createLedger9WalletProvider } from '@midnight-ntwrk/midnight-js-types';
//   const relay = { url: 'http://127.0.0.1:<port>', token };
//   const walletProvider = createLedger9WalletProvider(relayWalletProvider({
//     ...relay,
//     coinPublicKey, encryptionPublicKey,            // the page's own keys, hex
//     deserializeFinalized: (b) => ledger.Transaction.deserialize('signature', 'proof', 'binding', b),
//   }));
//   const midnightProvider = createLedger9MidnightProvider(relaySubmitter(relay));
//
// The relay adds DUST only; it never supplies coins.

export interface RelayOptions {
  /** The relay's base URL, e.g. `http://127.0.0.1:12345`. */
  url: string;
  /** The relay's bearer token, when it has one; a function is read again for each request, so a token saved later is sent. */
  token?: string | (() => string | undefined);
  /** A `fetch` to use instead of the global one. */
  fetch?: typeof fetch;
  /** How long a request keeps retrying, in all, while the relay answers that its wallet is not synced (default 60 s). */
  notSyncedWaitMs?: number;
}

/** Anything with the ledger's `serialize()`: an unbound or finalized ledger-v9 transaction. */
export interface SerializableTransaction {
  serialize(): Uint8Array;
}

/** A refusal or failure the relay answered with; `status` is the HTTP status. */
export class RelayRequestError extends Error {
  override readonly name = 'RelayRequestError';
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;
  constructor(status: number, message: string, retryAfterSeconds?: number) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface BalanceAnswer {
  /** The finalized transaction's bytes. */
  tx: Uint8Array;
  txHash: string;
  identifiers: string[];
  estimatedFeeSpecks: bigint;
  /** The TTL the relay gave its balancing intent. */
  ttl: Date;
}

export interface RelayAnswer {
  txId: string;
  txHash: string;
  identifiers: string[];
  estimatedFeeSpecks: bigint;
  ttl: Date;
  balanceMs: number;
  totalMs: number;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i]!.toString(16).padStart(2, '0');
  return s;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error('not hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** The relay's four routes. */
export function relayClient(options: RelayOptions) {
  const base = options.url.replace(/\/+$/, '');
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const notSyncedWaitMs = options.notSyncedWaitMs ?? 60_000;

  // While its wallet is not synced the relay refuses with 503 before it does anything; this can last a moment, for
  // example just after it submits. The request is sent again after the relay's Retry-After (1 to 10 s).
  async function call(method: 'GET' | 'POST', route: string, body?: unknown): Promise<Record<string, unknown>> {
    const started = Date.now();
    for (;;) {
      try {
        return await callOnce(method, route, body);
      } catch (e) {
        if (!(e instanceof RelayRequestError) || e.status !== 503 || !/not synced/.test(e.message)) throw e;
        const waitMs = Math.min(Math.max(e.retryAfterSeconds ?? 5, 1), 10) * 1000;
        if (Date.now() - started + waitMs > notSyncedWaitMs) throw e;
        await new Promise((ok) => setTimeout(ok, waitMs));
      }
    }
  }

  async function callOnce(method: 'GET' | 'POST', route: string, body?: unknown): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const token = typeof options.token === 'function' ? options.token() : options.token;
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await doFetch(`${base}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json: Record<string, unknown> = {};
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      // A body that is not JSON; the status says what happened.
    }
    if (!res.ok) {
      const retry = res.headers.get('retry-after');
      throw new RelayRequestError(
        res.status,
        `relay ${route}: ${res.status} ${typeof json.error === 'string' ? json.error : res.statusText}`,
        retry === null ? undefined : Number(retry),
      );
    }
    return json;
  }

  const ttlField = (ttl: Date | undefined) => (ttl === undefined ? {} : { ttl: ttl.toISOString() });

  return {
    /** POST /balance: proved, unbound bytes in; the finalized transaction out (not submitted). */
    async balance(tx: Uint8Array, ttl?: Date): Promise<BalanceAnswer> {
      const r = await call('POST', '/balance', { tx: bytesToHex(tx), ...ttlField(ttl) });
      return {
        tx: hexToBytes(String(r.tx)),
        txHash: String(r.txHash),
        identifiers: (r.identifiers as string[]) ?? [],
        estimatedFeeSpecks: BigInt(String(r.estimatedFeeSpecks ?? '0')),
        ttl: new Date(String(r.ttl)),
      };
    },
    /** POST /submit: finalized bytes in; the transaction id out. */
    async submit(tx: Uint8Array): Promise<string> {
      const r = await call('POST', '/submit', { tx: bytesToHex(tx) });
      return String(r.txId);
    },
    /** POST /relay: balance and submit in one call. */
    async relay(tx: Uint8Array, ttl?: Date): Promise<RelayAnswer> {
      const r = await call('POST', '/relay', { tx: bytesToHex(tx), ...ttlField(ttl) });
      return {
        txId: String(r.txId),
        txHash: String(r.txHash),
        identifiers: (r.identifiers as string[]) ?? [],
        estimatedFeeSpecks: BigInt(String(r.estimatedFeeSpecks ?? '0')),
        ttl: new Date(String(r.ttl)),
        balanceMs: Number(r.balanceMs),
        totalMs: Number(r.totalMs),
      };
    },
    /** GET /status: the relay wallet's addresses, balances and sync state. */
    async status(): Promise<Record<string, unknown>> {
      return call('GET', '/status');
    },
  };
}

export interface RelayWalletProviderOptions<F> extends RelayOptions {
  /** The caller's shielded coin public key (hex), returned by `getCoinPublicKey`. */
  coinPublicKey: string;
  /** The caller's shielded encryption public key (hex), returned by `getEncryptionPublicKey`. */
  encryptionPublicKey: string;
  /** The caller's ledger: `(b) => ledger.Transaction.deserialize('signature', 'proof', 'binding', b)`. */
  deserializeFinalized: (bytes: Uint8Array) => F;
}

/** The wallet provider midnight-js's `createLedger9WalletProvider` wraps: `balanceTx` posts to `/balance`. */
export function relayWalletProvider<U extends SerializableTransaction, F>(options: RelayWalletProviderOptions<F>) {
  const client = relayClient(options);
  return {
    getCoinPublicKey: (): string => options.coinPublicKey,
    getEncryptionPublicKey: (): string => options.encryptionPublicKey,
    async balanceTx(tx: U, ttl?: Date): Promise<F> {
      const answer = await client.balance(tx.serialize(), ttl);
      return options.deserializeFinalized(answer.tx);
    },
  };
}

/** The submitter midnight-js's `createLedger9MidnightProvider` wraps: `submitTx` posts to `/submit`. */
export function relaySubmitter(options: RelayOptions) {
  const client = relayClient(options);
  return (tx: SerializableTransaction): Promise<string> => client.submit(tx.serialize());
}
