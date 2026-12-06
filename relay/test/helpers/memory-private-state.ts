// An in-memory private state provider for tests: midnight-js's PrivateStateProvider surface without LevelDB (the
// level provider writes a database into the working directory). Import and export are not needed here.

export function memoryPrivateStateProvider() {
  const states = new Map<string, unknown>();
  const signingKeys = new Map<string, unknown>();
  let scope = '';
  const key = (id: string) => `${scope}:${id}`;
  return {
    setContractAddress(address: string): void {
      scope = String(address);
    },
    async set(id: string, state: unknown): Promise<void> {
      states.set(key(id), state);
    },
    async get(id: string): Promise<unknown> {
      return states.has(key(id)) ? states.get(key(id)) : null;
    },
    async remove(id: string): Promise<void> {
      states.delete(key(id));
    },
    async clear(): Promise<void> {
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
    async exportPrivateStates(): Promise<never> {
      throw new Error('not supported by the test provider');
    },
    async importPrivateStates(): Promise<never> {
      throw new Error('not supported by the test provider');
    },
    async exportSigningKeys(): Promise<never> {
      throw new Error('not supported by the test provider');
    },
    async importSigningKeys(): Promise<never> {
      throw new Error('not supported by the test provider');
    },
  };
}
