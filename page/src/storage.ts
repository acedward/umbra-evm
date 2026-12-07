// What the page keeps per MetaMask address, in an IndexedDB database `umbra-evm:<address>` of the page's origin:
//
//   private-states  midnight-js private states (Passport's coin store: the account's X25519 secret and the coin the
//                   next spend uses), keyed by contract address and private-state id
//   signing-keys    a contract's maintenance key, kept only while a deployment needs it
//   records         the page's own records: the account, the device (with its cached blind), the X25519 key pair,
//                   the deployment's progress, the coins found, the UmbraDB API key
//
// No mnemonic and no wallet key is ever stored: every secret here is derived from the wallet's signatures again.

import type { PrivateStateProvider } from '@midnight-ntwrk/midnight-js-types';

const STORES = ['private-states', 'signing-keys', 'records'] as const;
type StoreName = (typeof STORES)[number];

function promised<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

/** The start of every database name the page makes: `umbra-evm:<address>`. */
export const DATABASE_PREFIX = 'umbra-evm:';

export function databaseName(evmAddress: string): string {
  return `${DATABASE_PREFIX}${evmAddress.toLowerCase()}`;
}

export class PageStore {
  private constructor(private readonly db: IDBDatabase) {}

  static async open(evmAddress: string): Promise<PageStore> {
    const req = indexedDB.open(databaseName(evmAddress), 1);
    req.onupgradeneeded = () => {
      for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
    };
    return new PageStore(await promised(req));
  }

  private tx(store: StoreName, mode: IDBTransactionMode): IDBObjectStore {
    return this.db.transaction(store, mode).objectStore(store);
  }

  async get<T>(store: StoreName, key: string): Promise<T | undefined> {
    return (await promised(this.tx(store, 'readonly').get(key))) as T | undefined;
  }

  async put(store: StoreName, key: string, value: unknown): Promise<void> {
    await promised(this.tx(store, 'readwrite').put(value, key));
  }

  async delete(store: StoreName, key: string): Promise<void> {
    await promised(this.tx(store, 'readwrite').delete(key));
  }

  async keys(store: StoreName): Promise<string[]> {
    return (await promised(this.tx(store, 'readonly').getAllKeys())).map(String);
  }

  async clear(store: StoreName): Promise<void> {
    await promised(this.tx(store, 'readwrite').clear());
  }

  close(): void {
    this.db.close();
  }

  record<T>(key: string): Promise<T | undefined> {
    return this.get<T>('records', key);
  }

  setRecord(key: string, value: unknown): Promise<void> {
    return this.put('records', key, value);
  }
}

/** midnight-js's PrivateStateProvider over the page's store. `onSigningKey` hears of each maintenance key stored. */
export function indexedDbPrivateStateProvider(store: PageStore, onSigningKey: (address: string) => void = () => {}): PrivateStateProvider {
  const key = (address: string, id: string) => `${address}:${id}`;
  const notSupported = async (): Promise<never> => {
    throw new Error('the page does not export or import private states');
  };
  const provider = {
    forContract(contractAddress: string) {
      const address = String(contractAddress);
      return {
        contractAddress: address,
        set: (id: string, state: unknown) => store.put('private-states', key(address, id), state),
        get: async (id: string) => (await store.get('private-states', key(address, id))) ?? null,
        remove: (id: string) => store.delete('private-states', key(address, id)),
        async clear() {
          for (const k of await store.keys('private-states')) if (k.startsWith(`${address}:`)) await store.delete('private-states', k);
        },
        exportPrivateStates: notSupported,
        importPrivateStates: notSupported,
      };
    },
    clearAll: () => store.clear('private-states'),
    async setSigningKey(address: string, signingKey: unknown) {
      await store.put('signing-keys', String(address), signingKey);
      onSigningKey(String(address));
    },
    getSigningKey: async (address: string) => (await store.get('signing-keys', String(address))) ?? null,
    removeSigningKey: (address: string) => store.delete('signing-keys', String(address)),
    clearSigningKeys: () => store.clear('signing-keys'),
    exportPrivateStates: notSupported,
    importPrivateStates: notSupported,
    exportSigningKeys: notSupported,
    importSigningKeys: notSupported,
  };
  return provider as unknown as PrivateStateProvider;
}
