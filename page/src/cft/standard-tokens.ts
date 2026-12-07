// The standard confidential tokens of each network: UmbraCft contracts (`umbra-cft/`) deployed once, which any
// registered account may mint. The page lists them in its Confidential token card; it deploys no token.

export interface StandardToken {
  name: string;
  symbol: string;
  decimals: number;
  /** The contract address, 64 lower-case hex characters. */
  address: string;
}

const STANDARD_TOKENS: Readonly<Record<string, readonly StandardToken[]>> = {
  preprod: [
    { name: 'UmbraCFT-A', symbol: 'UmbraCFT-A', decimals: 6, address: '4537472bb5a76245a672aa7753bc8deab56903b380a4d9e7f7413e5af4636b5b' },
    { name: 'UmbraCFT-C', symbol: 'UmbraCFT-C', decimals: 0, address: '760e67d978df2238fd310dbe487f2a7bb0f78a9ef235f8074126b6b7fad6bd51' },
  ],
};

/** The standard tokens of `networkId`; none for a network without them (a local network). */
export function standardTokens(networkId: string): readonly StandardToken[] {
  return STANDARD_TOKENS[networkId] ?? [];
}
