// The page's chain reads. midnight-js reads contract state from the indexer through the page's host (`/indexer`,
// `/indexer/ws`; the host adds the key). The page's own reads go to UmbraDB, through the transport in use (the host's
// forward, or the attested TEE channel): whether a contract exists and where it was deployed, and the Zswap coins a
// contract holds. A coin the account holds is spent through its Merkle index; whether it is already spent is told by
// its nullifier. A contract-owned coin's commitment and nullifier depend on the coin and the contract address only, so
// the page computes both and looks them up among the outputs and inputs UmbraDB lists for the contract's blocks.

import * as ledger from '@midnightntwrk/ledger-v9';
import { hex0x, umbraGet, UmbraError } from './umbradb-check.ts';

export const indexerHttpUrl = (): string => `${location.origin}/indexer`;
export const indexerWsUrl = (): string => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/indexer/ws`;

export interface ContractDeploy {
  height: number;
  txHash: string;
}

/**
 * Where the contract at `address` was deployed, or null when UmbraDB knows no deploy of it. UmbraDB reads finalized
 * blocks only: a contract deployed in the last few blocks is not known yet.
 */
export async function contractDeploy(address: string): Promise<ContractDeploy | null> {
  try {
    const r = await umbraGet<{ deploy: { height: string; txHash: string } }>('/contracts/deploy', { address: hex0x(address) });
    return { height: Number(r.deploy.height), txHash: r.deploy.txHash };
  } catch (e) {
    if (e instanceof UmbraError && e.code === 'contract-not-found') return null;
    throw e;
  }
}

/** What the page has read of one contract's Zswap coins, kept between reads so that each read asks only for newer blocks. */
export interface ZswapScan {
  /** The last height read: newer blocks are asked for from the height after it. */
  height: number;
  /** The contract's coin outputs: commitment (hex, no prefix) to its Merkle index and the transaction that made it. */
  outputs: Record<string, { mtIndex: string; txHash?: string }>;
  /** The nullifiers (hex, no prefix) of the contract's spent coins. */
  nullifiers: string[];
}

/** A scan with nothing read yet, from the block of the contract's deployment. */
export const emptyScan = (deployHeight: number): ZswapScan => ({ height: Math.max(0, deployHeight - 1), outputs: {}, nullifiers: [] });

const STATES_PAGE = '1000';

interface ZswapBlock {
  height: string;
  transactions: { hash: string; txIndex: number }[] | null;
  zswap?: {
    outputs: { txIndex: number; commitment: string; treeIndex: string; contract: string | null }[];
    inputs: { txIndex: number; nullifier: string; contract: string | null }[];
  };
}

/**
 * `prior` brought up to UmbraDB's committed height. Every call of the contract records its state, so the heights at
 * which UmbraDB recorded one (`/contracts/states`) are the blocks that can move its coins; each of those blocks'
 * Zswap outputs and inputs owned by the contract are kept. Only blocks above `prior.height` are read.
 */
export async function scanContractZswap(address: string, prior: ZswapScan): Promise<ZswapScan> {
  const contract = hex0x(address);
  const heights = new Set<string>();
  let read: number | undefined;
  let cursor: string | null = null;
  do {
    const query: Record<string, string> = cursor === null
      ? { address: contract, since: String(prior.height), limit: STATES_PAGE }
      : { address: contract, cursor, limit: STATES_PAGE };
    const page: { height: string; states: { height: string }[]; nextCursor: string | null } = await umbraGet('/contracts/states', query);
    // The first page's committed height: the rows up to it are all read once the pages are. A row above it, from a
    // later page, is read again next time, which keeps the same coins.
    read ??= Number(page.height);
    for (const s of page.states) heights.add(s.height);
    cursor = page.nextCursor;
  } while (cursor !== null);

  const outputs = { ...prior.outputs };
  const nullifiers = new Set(prior.nullifiers);
  for (const h of [...heights].sort((a, b) => Number(a) - Number(b))) {
    for (const block of await zswapBlocks(h)) {
      const txHash = new Map((block.transactions ?? []).map((t) => [t.txIndex, t.hash]));
      for (const o of block.zswap?.outputs ?? []) {
        if (o.contract === contract) outputs[o.commitment.replace(/^0x/, '')] = { mtIndex: o.treeIndex, txHash: txHash.get(o.txIndex)?.replace(/^0x/, '') };
      }
      for (const i of block.zswap?.inputs ?? []) if (i.contract === contract) nullifiers.add(i.nullifier.replace(/^0x/, ''));
    }
  }
  return { height: Math.max(prior.height, read ?? prior.height), outputs, nullifiers: [...nullifiers] };
}

/** The block at `height` with its Zswap outputs and inputs (UmbraDB may split an answer: each part is asked for). */
async function zswapBlocks(height: string): Promise<ZswapBlock[]> {
  const blocks: ZswapBlock[] = [];
  let from: string | null = height;
  while (from !== null && BigInt(from) <= BigInt(height)) {
    const r: { blocks: ZswapBlock[]; next: string | null } = await umbraGet('/chain/blocks', { from, to: height, include: 'zswap' });
    blocks.push(...r.blocks);
    from = r.next;
  }
  return blocks;
}

// ── Zswap arithmetic (no network) ──────────────────────────────────────────

export interface CoinData {
  /** 32 bytes. */
  nonce: Uint8Array;
  /** The token type, 32 bytes. */
  color: Uint8Array;
  value: bigint;
}

const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function coinInfo(coin: CoinData): ledger.ShieldedCoinInfo {
  return { type: hexOf(coin.color), nonce: hexOf(coin.nonce), value: coin.value };
}

/** The commitment of `coin` held by the contract at `address` (hex, no prefix). */
export function contractCoinCommitment(coin: CoinData, address: string): string {
  return ledger.ZswapOutput.newContractOwned(coinInfo(coin), 0, address).commitment;
}

/**
 * The nullifier the ledger records when the contract at `address` spends `coin`. It does not depend on the coin's
 * Merkle index: the coin is placed at index 0 of an empty Zswap state, which only the input's construction needs.
 */
export function contractCoinNullifier(coin: CoinData, address: string): string {
  const info = coinInfo(coin);
  const output = ledger.ZswapOutput.newContractOwned(info, 0, address);
  let [state] = new ledger.ZswapChainState().tryApply(ledger.ZswapOffer.fromOutput(output, info.type, info.value));
  state = state.postBlockUpdate(new Date(), 3600n);
  return ledger.ZswapInput.newContractOwned({ ...info, mt_index: 0n }, 0, address, state).nullifier;
}
