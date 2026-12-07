// The page's chain reads: the indexer through the page's host (`/indexer`, `/indexer/ws`; the host adds the key), and
// the Zswap arithmetic the page needs to spend a coin the account holds:
//
// - a coin's Merkle index: the position of its commitment among the outputs of the transaction that created it,
//   plus that transaction's `zswapStartIndex`. The ledger inserts a transaction's commitments in this order: the
//   guaranteed offer, then the fallible offers by ascending segment; in each offer its outputs, then its transients.
// - whether a coin is spent: a contract-owned coin's nullifier depends on the coin and the contract address only (not
//   on its Merkle index), so the page computes it and looks for it among the inputs of the account's transactions.

import * as ledger from '@midnightntwrk/ledger-v9';
import { logged } from './log.ts';

export const indexerHttpUrl = (): string => `${location.origin}/indexer`;
export const indexerWsUrl = (): string => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/indexer/ws`;

/** One GraphQL query through the host, logged. */
export async function graphql<T>(what: string, query: string, variables: Record<string, unknown>): Promise<T> {
  return logged('chain', `indexer · ${what}`, variables, async () => {
    const res = await fetch(indexerHttpUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`indexer: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: T; errors?: { message?: string }[] };
    if (body.errors?.length) throw new Error(`indexer: ${body.errors.map((e) => e.message ?? '?').join('; ')}`);
    if (body.data === undefined) throw new Error('indexer: no data');
    return body.data;
  });
}

export interface ChainTransaction {
  hash: string;
  height: number;
  status: string;
  zswapStartIndex: number;
  zswapEndIndex: number;
  /** The serialized transaction, hex. */
  raw: string;
}

/** A transaction by hash, with its serialized bytes and its window in the Zswap commitment tree. */
export async function transactionByHash(hash: string): Promise<ChainTransaction> {
  const data = await graphql<{ transactions: Record<string, unknown>[] }>(
    'transaction',
    `query($offset: TransactionOffset!) { transactions(offset: $offset) {
      hash raw block { height }
      ... on RegularTransaction { zswapStartIndex zswapEndIndex transactionResult { status } }
    } }`,
    { offset: { hash: hash.replace(/^0x/, '') } },
  );
  const t = data.transactions[0];
  if (t === undefined) throw new Error(`the indexer has no transaction ${hash.slice(0, 16)}…`);
  if (typeof t.zswapStartIndex !== 'number' || typeof t.zswapEndIndex !== 'number') {
    throw new Error(`transaction ${hash.slice(0, 16)}… is not a regular transaction`);
  }
  return {
    hash: String(t.hash),
    height: Number((t.block as { height?: unknown } | undefined)?.height ?? 0),
    status: String((t.transactionResult as { status?: unknown } | undefined)?.status ?? ''),
    zswapStartIndex: t.zswapStartIndex,
    zswapEndIndex: t.zswapEndIndex,
    raw: String(t.raw),
  };
}

/** The chain tip's height. */
export async function tipHeight(): Promise<number> {
  const data = await graphql<{ block: { height: number } | null }>('latest block', 'query { block { height } }', {});
  return Number(data.block?.height ?? 0);
}

export interface ContractAction {
  kind: 'ContractDeploy' | 'ContractCall' | 'ContractUpdate';
  entryPoint?: string;
  txHash: string;
  identifiers: string[];
  height: number;
}

const TX_FIELDS = 'transaction { hash block { height } ... on RegularTransaction { identifiers } }';
const ACTION_FIELDS = `__typename
  ... on ContractDeploy { ${TX_FIELDS} }
  ... on ContractCall { entryPoint ${TX_FIELDS} }
  ... on ContractUpdate { ${TX_FIELDS} }`;

function toAction(a: Record<string, unknown>): ContractAction {
  const t = (a.transaction ?? {}) as { hash?: unknown; block?: { height?: unknown }; identifiers?: unknown[] };
  return {
    kind: a.__typename as ContractAction['kind'],
    entryPoint: typeof a.entryPoint === 'string' ? a.entryPoint : undefined,
    txHash: String(t.hash ?? ''),
    identifiers: (t.identifiers ?? []).map(String),
    height: Number(t.block?.height ?? 0),
  };
}

/** The contract's latest action, or null when the indexer knows no contract at the address. */
export async function latestContractAction(address: string): Promise<ContractAction | null> {
  const data = await graphql<{ contractAction: Record<string, unknown> | null }>(
    'latest contract action',
    `query($address: HexEncoded!) { contractAction(address: $address) { ${ACTION_FIELDS} } }`,
    { address },
  );
  return data.contractAction ? toAction(data.contractAction) : null;
}

/**
 * Every action of the contract from `fromHeight` (its deployment's block, when known) to its latest one: the
 * `contractActions` subscription replays them in order; it is closed once the latest action has arrived.
 */
export async function contractActions(address: string, fromHeight = 0, timeoutMs = 60_000): Promise<ContractAction[]> {
  const frontier = await latestContractAction(address);
  if (!frontier) return [];
  return logged('chain', 'indexer · contract actions (subscription)', { address, fromHeight }, () =>
    new Promise<ContractAction[]>((resolve, reject) => {
      const actions: ContractAction[] = [];
      const ws = new WebSocket(indexerWsUrl(), 'graphql-transport-ws');
      let settled = false;
      let drain: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (drain) clearTimeout(drain);
        try {
          ws.close();
        } catch {
          // Already closed.
        }
        if (error) reject(error);
        else resolve(actions);
      };
      const deadline = setTimeout(() => finish(new Error(`the action replay took over ${timeoutMs / 1000} s (${actions.length} received)`)), timeoutMs);
      ws.addEventListener('error', () => finish(new Error('indexer subscription: connection error')));
      ws.addEventListener('close', (e) => {
        if (!drain) finish(new Error(`indexer subscription closed (${e.code}) before the latest action arrived`));
      });
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'connection_init' })));
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string; payload?: { data?: { contractActions: Record<string, unknown> }; errors?: unknown[] } };
        if (msg.type === 'connection_ack') {
          ws.send(JSON.stringify({
            id: '1',
            type: 'subscribe',
            payload: {
              query: `subscription($address: HexEncoded!, $height: Int!) { contractActions(address: $address, offset: { height: $height }) { ${ACTION_FIELDS} } }`,
              variables: { address, height: fromHeight },
            },
          }));
        } else if (msg.type === 'next') {
          if (msg.payload?.errors?.length) return finish(new Error(`indexer subscription: ${JSON.stringify(msg.payload.errors)}`));
          const a = toAction(msg.payload!.data!.contractActions);
          actions.push(a);
          // The stream stays open for new actions; stop once the latest one is in, after a short wait for actions of
          // the same transaction.
          if (a.txHash === frontier.txHash && !drain) drain = setTimeout(() => finish(), 500);
        } else if (msg.type === 'error') {
          finish(new Error(`indexer subscription: ${JSON.stringify(msg.payload)}`));
        } else if (msg.type === 'complete') {
          finish();
        }
      });
    }), (v) => [`${v.length} actions`]);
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

function decodeTransaction(rawHex: string) {
  const raw = rawHex.replace(/^0x/, '');
  const bytes = new Uint8Array(raw.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(raw.slice(2 * i, 2 * i + 2), 16);
  return ledger.Transaction.deserialize('signature', 'proof', 'binding', bytes);
}

function offersInOrder(tx: ReturnType<typeof decodeTransaction>) {
  const offers = [];
  if (tx.guaranteedOffer) offers.push(tx.guaranteedOffer);
  if (tx.fallibleOffer) for (const segment of [...tx.fallibleOffer.keys()].sort((a, b) => a - b)) offers.push(tx.fallibleOffer.get(segment)!);
  return offers;
}

/** The commitments a transaction inserts into the Zswap tree, in the order the ledger inserts them. */
export function commitmentsInOrder(rawHex: string): string[] {
  const out: string[] = [];
  for (const offer of offersInOrder(decodeTransaction(rawHex))) {
    for (const o of offer.outputs) out.push(o.commitment);
    for (const t of offer.transients) out.push(t.commitment);
  }
  return out;
}

/** The nullifiers a transaction records (its inputs' and its transients'). */
export function nullifiersOf(rawHex: string): string[] {
  const out: string[] = [];
  for (const offer of offersInOrder(decodeTransaction(rawHex))) {
    for (const i of offer.inputs) out.push(i.nullifier);
    for (const t of offer.transients) out.push(t.nullifier);
  }
  return out;
}

/**
 * The Merkle index of the commitment `commitment` created by `tx`, or undefined when `tx` does not create it. Refuses
 * a transaction whose commitment count does not fill its tree window (the order above would not hold).
 */
export function merkleIndexIn(tx: ChainTransaction, commitment: string): bigint | undefined {
  const all = commitmentsInOrder(tx.raw);
  if (all.length !== tx.zswapEndIndex - tx.zswapStartIndex) {
    throw new Error(`transaction ${tx.hash.slice(0, 16)}…: ${all.length} commitments for a tree window of ${tx.zswapEndIndex - tx.zswapStartIndex}`);
  }
  const at = all.indexOf(commitment);
  return at < 0 ? undefined : BigInt(tx.zswapStartIndex + at);
}
