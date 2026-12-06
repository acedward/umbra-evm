// Direct reads of the localnet indexer's GraphQL: a transaction's result, block and paid fee, by identifier.

export interface IndexedTx {
  hash: string;
  status: string;
  feeSpecks: bigint;
  height: number;
}

export async function gql<T>(indexerHttp: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(indexerHttp, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const j = (await res.json()) as { data?: T; errors?: unknown };
  if (j.errors) throw new Error(`indexer: ${JSON.stringify(j.errors)}`);
  return j.data as T;
}

/** Waits until the indexer reports the transaction with `identifier` (or hash), and returns its result. */
export async function waitForTx(indexerHttp: string, id: { identifier: string } | { hash: string }, timeoutMs = 120_000): Promise<IndexedTx> {
  const deadline = Date.now() + timeoutMs;
  const query = `query($offset: TransactionOffset!) { transactions(offset: $offset) {
    hash ... on RegularTransaction { fee transactionResult { status } block { height } } } }`;
  for (;;) {
    const d = await gql<{ transactions: any[] }>(indexerHttp, query, { offset: id });
    const t = d.transactions?.[0];
    if (t && t.transactionResult) {
      return { hash: t.hash, status: t.transactionResult.status, feeSpecks: BigInt(t.fee ?? '0'), height: t.block.height };
    }
    if (Date.now() > deadline) throw new Error(`the indexer did not report ${JSON.stringify(id)} within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

export const SPECK_PER_DUST = 10n ** 15n;

export function dust(specks: bigint): number {
  return Number(specks) / 1e15;
}
