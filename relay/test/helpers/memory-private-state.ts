// An in-memory private state provider for tests: midnight-js 5.0.1's PrivateStateProvider surface without LevelDB (the
// level provider writes a database into the working directory). States are scoped with `forContract(address)`. Import
// and export are not needed here.

export function memoryPrivateStateProvider() {
  const states = new Map<string, unknown>();
  const signingKeys = new Map<string, unknown>();
  return {
    forContract(address: string) {
      const scoped = (id: string) => `${String(address)}:${id}`;
      return {
        contractAddress: address,
        async set(id: string, state: unknown): Promise<void> {
          states.set(scoped(id), state);
        },
        async get(id: string): Promise<unknown> {
          return states.has(scoped(id)) ? states.get(scoped(id)) : null;
        },
        async remove(id: string): Promise<void> {
          states.delete(scoped(id));
        },
        async clear(): Promise<void> {
          for (const k of [...states.keys()]) if (k.startsWith(`${String(address)}:`)) states.delete(k);
        },
        async exportPrivateStates(): Promise<never> {
          throw new Error('not supported by the test provider');
        },
        async importPrivateStates(): Promise<never> {
          throw new Error('not supported by the test provider');
        },
      };
    },
    async clearAll(): Promise<void> {
      states.clear();
    },
    async setSigningKey(address: string, signingKey: unknown): Promise<void> {
      signingKeys.set(String(address), signingKey);
    },
    async getSigningKey(address: string): Promise<unknown> {
      return signingKeys.get(String(address)) ?? null;
    },
    async removeSigningKey(address: string): Promise<void> {
      signingKeys.delete(String(address));
    },
    async clearSigningKeys(): Promise<void> {
      signingKeys.clear();
    },
    async exportSigningKeys(): Promise<never> {
      throw new Error('not supported by the test provider');
    },
    async importSigningKeys(): Promise<never> {
      throw new Error('not supported by the test provider');
    },
  };
}
